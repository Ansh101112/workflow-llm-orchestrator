import type { LLMProvider, Plan, StepResult } from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';
import { extractJSON } from '../llm/provider.ts';
import { validatePlan } from '../planner/schema.ts';

/**
 * Repairs a plan after execution or verification says it did not work.
 *
 * Three things make this different from "just call the planner again":
 *
 *  1. **Evidence.** The failed step, the actual error text, and the verifier's
 *     stated reason all go into the prompt. Without the specific reason a model
 *     tends to re-emit the same plan with cosmetic edits.
 *  2. **Completed work is preserved.** Steps that already succeeded keep their
 *     ids and their outputs; the executor is handed the existing state and
 *     skips them. Replanning re-runs the broken suffix, not the whole workflow.
 *  3. **A bounded budget with a distinct outcome.** After `maxReplans` the run
 *     terminates as an honest failure carrying the last diagnosis, rather than
 *     looping until it runs out of tokens.
 */

const SYSTEM = `<<REPLANNER>>
A workflow plan you produced did not work. You are given the goal, the plan, and
exactly what went wrong.

Return ONE corrected JSON plan, same schema as before, no prose.

Rules:
- Steps listed as ALREADY SUCCEEDED must keep their id, tool and args. Their
  outputs still exist and will not be recomputed. Reference them with {{id}}.
- Change what actually failed. If a tool was the wrong choice, choose a
  different tool -- do not re-issue the same call and hope.
- If the failure was a missing intermediate step, insert it.
- Do not restate the goal as an answer. Do not add unnecessary steps.`;

export interface ReplanOutcome {
  plan?: Plan;
  errors: string[];
  diagnosis: string;
}

export class Replanner {
  private readonly llm: LLMProvider;
  private readonly registry: ToolRegistry;
  private readonly maxSteps: number;

  constructor(llm: LLMProvider, registry: ToolRegistry, maxSteps = 12) {
    this.llm = llm;
    this.registry = registry;
    this.maxSteps = maxSteps;
  }

  async replan(
    goal: string,
    plan: Plan,
    results: Map<string, StepResult>,
    goalFailure?: string,
  ): Promise<ReplanOutcome> {
    const succeeded = plan.steps.filter((s) => results.get(s.id)?.status === 'ok');
    const problems = plan.steps
      .map((s) => ({ step: s, r: results.get(s.id) }))
      .filter(({ r }) => r && (r.status !== 'ok' || r.verdict?.passed === false));

    const diagnosis = problems.length
      ? problems
          .map(({ step, r }) =>
            r!.status !== 'ok'
              ? `step "${step.id}" (${step.tool}) ${r!.status}: ${r!.error}`
              : `step "${step.id}" (${step.tool}) ran but failed verification: ${r!.verdict?.reason}`)
          .join('; ')
      : (goalFailure ?? 'the final answer did not satisfy the goal');

    const content = [
      `AVAILABLE TOOLS:\n${this.registry.describe()}`,
      `GOAL: ${goal}`,
      `PREVIOUS PLAN:\n${JSON.stringify(plan, null, 2)}`,
      `ALREADY SUCCEEDED (keep these unchanged): ${
        succeeded.length ? succeeded.map((s) => s.id).join(', ') : 'none'
      }`,
      `WHAT WENT WRONG: ${diagnosis}`,
      goalFailure ? `GOAL-LEVEL VERDICT: ${goalFailure}` : '',
    ].filter(Boolean).join('\n\n');

    const res = await this.llm.complete(
      [{ role: 'system', content: SYSTEM }, { role: 'user', content }],
      { json: true, temperature: 0 },
    );

    let parsed: unknown;
    try {
      parsed = extractJSON(res.text);
    } catch (err) {
      return { errors: [`replanner output was not JSON: ${(err as Error).message}`], diagnosis };
    }

    const validated = validatePlan(parsed, this.registry, this.maxSteps);
    if (!validated.ok || !validated.plan) {
      return { errors: validated.errors, diagnosis };
    }

    // A "repair" that reproduces the broken plan byte for byte is not a repair;
    // accepting it would spend the whole replan budget on identical attempts.
    if (canonical(validated.plan) === canonical(plan)) {
      return { errors: ['replanner returned an unchanged plan'], diagnosis };
    }

    return { plan: validated.plan, errors: validated.errors, diagnosis };
  }
}

function canonical(plan: Plan): string {
  return JSON.stringify({
    steps: plan.steps
      .map((s) => ({ id: s.id, tool: s.tool, args: s.args }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    finalStep: plan.finalStep,
  });
}
