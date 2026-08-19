import type {
  LLMProvider, Plan, StepResult, TraceEvent,
} from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';
import { getPath } from '../tools/builtins.ts';
import { REF_PATTERN } from '../planner/schema.ts';

/**
 * Executes a validated plan DAG.
 *
 * Scheduling is level-free: a step runs the moment all of its dependencies have
 * succeeded, up to a concurrency cap. That matters because the common shape of
 * an LLM workflow is a wide fan-out (fetch five sources) feeding a narrow
 * synthesis, and running that serially wastes most of the wall clock.
 *
 * Failure policy is deliberately split:
 *  - **Transient** failures (timeout, network, rate limit) are retried with
 *    backoff, and never for a tool marked `mutating` -- retrying a side effect
 *    is how you end up writing the same file twice.
 *  - **Semantic** failures (bad args, wrong tool for the job) are not retried
 *    at all. Running the same wrong call again produces the same wrong result;
 *    that case belongs to the replanner.
 */

export interface ExecutorOptions {
  concurrency?: number;
  maxStepRetries?: number;
  stepTimeoutMs?: number;
  emit?: (e: Omit<TraceEvent, 't'>) => void;
}

export interface ExecutionState {
  results: Map<string, StepResult>;
  outputs: Map<string, unknown>;
}

const TRANSIENT = /timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|rate.?limit|429|50[234]/i;

export class Executor {
  private readonly registry: ToolRegistry;
  private readonly llm: LLMProvider;
  private readonly opts: ExecutorOptions;

  constructor(registry: ToolRegistry, llm: LLMProvider, opts: ExecutorOptions = {}) {
    this.registry = registry;
    this.llm = llm;
    this.opts = opts;
  }

  async run(plan: Plan, state?: ExecutionState): Promise<ExecutionState> {
    const concurrency = Math.max(1, this.opts.concurrency ?? 4);
    const results = state?.results ?? new Map<string, StepResult>();
    const outputs = state?.outputs ?? new Map<string, unknown>();

    const pending = new Map(plan.steps.map((s) => [s.id, s]));
    // Steps carried over from a previous attempt do not run again.
    for (const id of results.keys()) {
      if (results.get(id)?.status === 'ok') pending.delete(id);
    }

    const running = new Set<Promise<void>>();
    let blocked = false;

    while (pending.size || running.size) {
      const ready = [...pending.values()].filter((s) =>
        s.dependsOn.every((d) => results.get(d)?.status === 'ok'),
      );

      if (!ready.length && !running.size) {
        // Nothing can proceed: every remaining step is downstream of a failure.
        for (const step of pending.values()) {
          results.set(step.id, {
            stepId: step.id, tool: step.tool, status: 'skipped',
            error: `blocked by failed dependency (${step.dependsOn.join(', ')})`,
            attempts: 0, ms: 0,
          });
        }
        blocked = true;
        break;
      }

      for (const step of ready.slice(0, concurrency - running.size)) {
        pending.delete(step.id);
        // The de-registration is chained *inside* the tracked promise, so by
        // the time `Promise.race` wakes the scheduler the slot is already free.
        // Doing it in a detached `.finally` leaves the loop briefly believing
        // the worker is still busy and under-fills the concurrency budget.
        const task: Promise<void> = (async () => {
          const res = await this.runStep(step, outputs);
          results.set(step.id, res);
          if (res.status === 'ok') outputs.set(step.id, res.output);
        })().then(() => {
          running.delete(task);
        });
        running.add(task);
      }

      if (running.size) await Promise.race(running);
    }

    if (blocked) this.opts.emit?.({ phase: 'execute', level: 'warn', msg: 'execution halted: unsatisfiable dependencies' });
    return { results, outputs };
  }

  private async runStep(
    step: Plan['steps'][number],
    outputs: Map<string, unknown>,
  ): Promise<StepResult> {
    const tool = this.registry.get(step.tool)!;
    const maxRetries = tool.mutating ? 0 : (this.opts.maxStepRetries ?? 2);
    const started = performance.now();
    let attempts = 0;
    let lastError = '';

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts++;
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        this.opts.stepTimeoutMs ?? 30_000,
      );
      try {
        const args = resolveRefs(step.args, outputs) as Record<string, unknown>;
        this.opts.emit?.({ phase: 'execute', level: 'info', msg: `-> ${step.id} ${step.tool}`, data: args });

        const output = await tool.run(args, {
          llm: this.llm,
          signal: controller.signal,
          log: (msg, data) => this.opts.emit?.({ phase: 'execute', level: 'info', msg: `   ${msg}`, data }),
        });

        return {
          stepId: step.id, tool: step.tool, status: 'ok', output,
          attempts, ms: performance.now() - started,
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const transient = TRANSIENT.test(lastError) || controller.signal.aborted;
        this.opts.emit?.({
          phase: 'execute',
          level: 'warn',
          msg: `   ${step.id} failed (${transient ? 'transient' : 'semantic'}): ${lastError}`,
        });
        if (!transient || attempt === maxRetries) break;
        await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
      } finally {
        clearTimeout(timeout);
      }
    }

    return {
      stepId: step.id, tool: step.tool, status: 'failed', error: lastError,
      attempts, ms: performance.now() - started,
    };
  }
}

/**
 * Substitutes `{{stepId}}` / `{{stepId.a.b[0]}}` references.
 *
 * A string that is *exactly* one reference yields the referenced value with its
 * type intact, so a number stays a number instead of becoming "42". Anything
 * else is interpolated as text.
 */
export function resolveRefs(value: unknown, outputs: Map<string, unknown>): unknown {
  if (typeof value === 'string') {
    const whole = value.match(/^\s*\{\{\s*([A-Za-z0-9_]+)((?:\.[\w[\]]+)*)\s*\}\}\s*$/);
    if (whole) return lookup(whole[1], whole[2], outputs);

    return value.replace(REF_PATTERN, (_m, id: string, path: string) => {
      const v = lookup(id, path, outputs);
      return typeof v === 'string' ? v : JSON.stringify(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, outputs));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveRefs(v, outputs)]),
    );
  }
  return value;
}

function lookup(id: string, path: string, outputs: Map<string, unknown>): unknown {
  if (!outputs.has(id)) throw new Error(`reference {{${id}}} has no value: step "${id}" did not produce output`);
  const base = outputs.get(id);
  if (!path) return base;
  const clean = path.replace(/^\./, '');
  // Tools often return JSON as text; reach into it rather than failing.
  const target = typeof base === 'string' ? tryParse(base) : base;
  return getPath(target, clean);
}

function tryParse(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
