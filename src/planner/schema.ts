import type { Plan, PlanStep } from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';

// Checks a plan the LLM gave us before we run any of it.
//
// LLMs get plans wrong in a few predictable ways, so there is one check here
// for each of them:
//   - makes up a tool that doesn't exist
//   - passes an argument with the wrong name or type
//   - references a step id that isn't in the plan
//   - creates a loop (step A waits on B, B waits on A)
//   - returns a huge plan with dozens of steps
//
// Error messages here go straight back to the model so it can fix the plan.
// That's why each one says what is wrong AND what is allowed.

export const REF_PATTERN = /\{\{\s*([A-Za-z0-9_]+)((?:\.[\w[\]]+)*)\s*\}\}/g;

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  plan?: Plan;
}

export function validatePlan(
  raw: unknown,
  registry: ToolRegistry,
  maxSteps: number,
): ValidationResult {
  const errors: string[] = [];
  const obj = raw as Record<string, unknown>;

  if (typeof obj !== 'object' || obj === null) {
    return { ok: false, errors: ['plan must be a JSON object'] };
  }
  if (typeof obj.goal !== 'string' || !obj.goal.trim()) {
    errors.push('plan.goal must be a non-empty string');
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    return { ok: false, errors: [...errors, 'plan.steps must be a non-empty array'] };
  }
  if (obj.steps.length > maxSteps) {
    errors.push(`plan has ${obj.steps.length} steps; the limit is ${maxSteps}`);
  }

  const steps: PlanStep[] = [];
  const seen = new Set<string>();

  obj.steps.forEach((s: unknown, i: number) => {
    const step = s as Record<string, unknown>;
    const where = `steps[${i}]`;
    if (typeof step?.id !== 'string' || !step.id.trim()) {
      errors.push(`${where}.id must be a non-empty string`);
      return;
    }
    if (seen.has(step.id)) {
      errors.push(`${where}: duplicate step id "${step.id}"`);
      return;
    }
    seen.add(step.id);

    if (typeof step.tool !== 'string') {
      errors.push(`${where}.tool must be a string`);
      return;
    }
    if (!registry.get(step.tool)) {
      errors.push(
        `${where}: unknown tool "${step.tool}". Use only: ${registry.names().join(', ')}`,
      );
      return;
    }

    const args = (step.args ?? {}) as Record<string, unknown>;
    if (typeof args !== 'object' || args === null || Array.isArray(args)) {
      errors.push(`${where}.args must be an object`);
      return;
    }
    errors.push(...registry.validateArgs(step.tool, args).map((e) => `${where}: ${e}`));

    const declared = Array.isArray(step.dependsOn) ? (step.dependsOn as string[]) : [];
    // If args contain {{s1}}, this step needs s1 whether or not the model
    // bothered to list it in dependsOn. So we add those in ourselves.
    const derived = referencedSteps(args);
    const dependsOn = [...new Set([...declared.filter((d) => typeof d === 'string'), ...derived])];

    steps.push({
      id: step.id,
      tool: step.tool,
      args,
      dependsOn,
      rationale: typeof step.rationale === 'string' ? step.rationale : undefined,
      expects: typeof step.expects === 'string' ? step.expects : undefined,
    });
  });

  const ids = new Set(steps.map((s) => s.id));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) {
        errors.push(
          `step "${step.id}" depends on "${dep}", which is not a step id. Valid ids: ${[...ids].join(', ')}`,
        );
      }
    }
  }

  const finalStep = typeof obj.finalStep === 'string' ? obj.finalStep : steps[steps.length - 1]?.id;
  if (!finalStep || !ids.has(finalStep)) {
    errors.push(`plan.finalStep "${finalStep}" is not one of the step ids`);
  }

  const cycle = findCycle(steps);
  if (cycle) {
    errors.push(`dependency cycle: ${cycle.join(' -> ')}. The plan must be a DAG.`);
  }

  const unreachable = steps
    .map((s) => s.id)
    .filter((id) => id !== finalStep && !contributesTo(id, finalStep!, steps));
  if (unreachable.length) {
    // Only a warning, not an error. A step can genuinely be a dead end on
    // purpose (like writing a file), but usually it means the data flow is
    // broken and the planner forgot to connect something.
    errors.push(
      `WARN steps [${unreachable.join(', ')}] do not feed into finalStep "${finalStep}"`,
    );
  }

  const fatal = errors.filter((e) => !e.startsWith('WARN'));
  return {
    ok: fatal.length === 0,
    errors,
    plan: fatal.length === 0
      ? { goal: String(obj.goal ?? ''), steps, finalStep: finalStep! }
      : undefined,
  };
}

// Walks through args (including nested objects/arrays) and collects every
// step id mentioned in a {{stepId}} or {{stepId.some.path}} template.
export function referencedSteps(args: unknown): string[] {
  const found = new Set<string>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      for (const m of v.matchAll(REF_PATTERN)) found.add(m[1]);
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === 'object') {
      Object.values(v).forEach(walk);
    }
  };
  walk(args);
  return [...found];
}

function findCycle(steps: PlanStep[]): string[] | null {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = new Map<string, 0 | 1 | 2>(); // 0 unvisited, 1 on stack, 2 done
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const cyc = visit(dep);
      if (cyc) return cyc;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };

  for (const s of steps) {
    const cyc = visit(s.id);
    if (cyc) return cyc;
  }
  return null;
}

function contributesTo(id: string, target: string, steps: PlanStep[]): boolean {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const seen = new Set<string>();
  const walk = (cur: string): boolean => {
    if (cur === id) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    return (byId.get(cur)?.dependsOn ?? []).some(walk);
  };
  return walk(target);
}
