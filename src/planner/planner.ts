import type { LLMMessage, LLMProvider, Plan } from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';
import { extractJSON } from '../llm/provider.ts';
import { validatePlan } from './schema.ts';

// Turns a plain English goal into a validated plan.
//
// The loop: ask the model -> parse the JSON -> validate it -> if it's invalid,
// send the exact errors back and ask for a fix. Capped at maxRepairs, because
// a model that can't produce a valid plan in 3 tries won't manage it in 30,
// and every try costs tokens.
//
// Why build the whole plan up front instead of deciding one step at a time
// (the ReAct style)?
//   - we can check the entire plan before anything runs
//   - steps that don't depend on each other can run in parallel
//   - a failure is isolated to one step instead of ruining one long chat

const SYSTEM = `<<PLANNER>>
You are a workflow planner. You do not execute anything. You emit a plan.

Return ONE JSON object, no prose, no markdown fence:

{
  "goal": "<restate the goal>",
  "steps": [
    {
      "id": "s1",
      "tool": "<tool name>",
      "args": { "<arg>": "<value>" },
      "dependsOn": [],
      "rationale": "<one line: why this step>",
      "expects": "<what a correct output looks like>"
    }
  ],
  "finalStep": "<id of the step whose output answers the goal>"
}

Rules:
- Use ONLY the listed tools. Never invent a tool or an argument name.
- To use an earlier step's output, write {{stepId}} inside a string argument.
  Reach into structured output with a path: {{s1.items[0].name}}.
- Steps form a DAG. Anything not connected by dependsOn may run in parallel, so
  do not create dependencies you do not need.
- Prefer the cheapest tool that can do the job. Tools marked EXPENSIVE call the
  model again; use them only for genuinely open-ended work.
- Tools marked MUTATING have side effects. Never use one speculatively.
- Keep the plan minimal. Every step must be necessary to reach the goal.
- "expects" is checked by a verifier. Make it concrete and falsifiable.`;

export interface PlannerOptions {
  maxRepairs?: number;
  maxSteps?: number;
  // Swap out the planner instructions. Unset means the SYSTEM text above.
  // It's here so an experiment can measure what the prompt is actually worth
  // rather than assume it.
  systemPrompt?: string;
}

export interface PlanOutcome {
  plan?: Plan;
  errors: string[];
  attempts: number;
}

export class Planner {
  private readonly llm: LLMProvider;
  private readonly registry: ToolRegistry;
  private readonly opts: PlannerOptions;

  constructor(llm: LLMProvider, registry: ToolRegistry, opts: PlannerOptions = {}) {
    this.llm = llm;
    this.registry = registry;
    this.opts = opts;
  }

  async plan(goal: string, log?: (msg: string, data?: unknown) => void): Promise<PlanOutcome> {
    const maxRepairs = this.opts.maxRepairs ?? 2;
    const maxSteps = this.opts.maxSteps ?? 12;

    // Annotated, not inferred: the repair loop appends 'assistant' turns below,
    // and an inferred literal type would narrow this to 'system' | 'user'.
    const messages: LLMMessage[] = [
      { role: 'system', content: this.opts.systemPrompt?.trim() || SYSTEM },
      {
        role: 'user',
        content: `AVAILABLE TOOLS:\n${this.registry.describe()}\n\nGOAL: ${goal}`,
      },
    ];

    let errors: string[] = [];
    for (let attempt = 1; attempt <= maxRepairs + 1; attempt++) {
      const res = await this.llm.complete(messages, { json: true, temperature: 0 });

      let parsed: unknown;
      try {
        parsed = extractJSON(res.text);
      } catch (err) {
        errors = [`response was not valid JSON: ${(err as Error).message}`];
        log?.('planner produced unparseable output', { attempt });
        messages.push(
          { role: 'assistant', content: res.text },
          { role: 'user', content: `That was not parseable JSON. ${errors[0]}\nReturn only the JSON object.` },
        );
        continue;
      }

      const result = validatePlan(parsed, this.registry, maxSteps);
      errors = result.errors;

      if (result.ok && result.plan) {
        const warnings = errors.filter((e) => e.startsWith('WARN'));
        if (warnings.length) log?.('plan validated with warnings', { warnings });
        return { plan: result.plan, errors: warnings, attempts: attempt };
      }

      log?.('plan rejected by validator', { attempt, errors });
      messages.push(
        { role: 'assistant', content: res.text },
        {
          role: 'user',
          content:
            `That plan is invalid:\n${errors.map((e) => `- ${e}`).join('\n')}\n\n` +
            `Fix every issue and return the corrected JSON object only.`,
        },
      );
    }

    return { errors, attempts: maxRepairs + 1 };
  }
}

// Exported so a caller can show the default as an editable starting point.
export { SYSTEM as PLANNER_SYSTEM_PROMPT };
