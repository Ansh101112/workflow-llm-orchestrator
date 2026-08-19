import type { LLMProvider, Plan, StepResult } from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';
import { extractJSON } from '../llm/provider.ts';
import { validatePlan } from '../planner/schema.ts';

// Fixes a plan after something failed.
//
// This is NOT just "call the planner again". Three differences:
//
// 1. We send the evidence. The step that broke, the actual error text, and
//    what the verifier said. If you only tell a model "that didn't work" it
//    usually sends back the same plan with tiny cosmetic changes.
//
// 2. We keep the work that succeeded. Those steps keep their ids and outputs,
//    and the executor skips them. We only re-run the broken part.
//
// 3. There's a hard limit. After maxReplans we stop and report failure with
//    the last diagnosis, instead of looping until the tokens run out.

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
  private readonly system: string;

  constructor(llm: LLMProvider, registry: ToolRegistry, maxSteps = 12, systemPrompt?: string) {
    this.llm = llm;
    this.registry = registry;
    this.maxSteps = maxSteps;
    this.system = systemPrompt?.trim() || SYSTEM;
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
      [{ role: 'system', content: this.system }, { role: 'user', content }],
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

    // If the "fixed" plan is identical to the broken one, it isn't a fix.
    // Accepting it would burn the whole replan budget re-running the same
    // failing steps, so reject it now.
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

// Exported so a caller can show the default as an editable starting point.
export { SYSTEM as REPLANNER_SYSTEM_PROMPT };
