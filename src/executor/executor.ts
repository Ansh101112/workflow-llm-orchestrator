import type {
  LLMProvider, Plan, StepResult, TraceEvent,
} from '../types.ts';
import type { ToolRegistry } from '../registry/toolRegistry.ts';
import { getPath } from '../tools/builtins.ts';
import { REF_PATTERN } from '../planner/schema.ts';

// Runs a plan that has already been validated.
//
// Scheduling: a step starts as soon as all the steps it depends on have
// succeeded (up to `concurrency` at once). We don't wait for a whole "level"
// to finish. A typical workflow fetches 5 things and then combines them --
// doing those 5 one after another would waste most of the time.
//
// Two kinds of failure, handled differently:
//
//   temporary  timeout, connection reset, 429, 5xx
//              -> retry with a growing delay
//
//   real       wrong argument, wrong tool for the job
//              -> don't retry. The same call gives the same wrong result.
//                 The replanner deals with this one.
//
// Tools marked `mutating` are never retried at all, even for a timeout --
// retrying something that writes a file can write it twice.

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
        // Nothing left can run, because everything remaining is waiting on a
        // step that failed. Mark them skipped so the log shows the damage.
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
        // Note the `.then` that removes the task is chained INSIDE the promise
        // we track. If we did the removal in a separate `.finally`, the loop
        // could wake up and still think this slot is busy, so we'd run fewer
        // steps in parallel than we're allowed to.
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

// Replaces {{stepId}} and {{stepId.a.b[0]}} with the actual output.
//
// Important detail: if the string is ONLY a reference ("{{s2}}"), we return the
// real value and keep its type -- a number stays a number. If the reference is
// inside other text ("total is {{s2}}"), it becomes a string.
// Without this, every number would silently turn into "42" and downstream
// steps expecting a number would break.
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
