import type {
  LLMProvider, OrchestratorConfig, Plan, RunResult, StepResult, Verdict,
} from './types.ts';
import { ToolRegistry } from './registry/toolRegistry.ts';
import { InstrumentedProvider } from './llm/provider.ts';
import { Planner } from './planner/planner.ts';
import { Executor, type ExecutionState } from './executor/executor.ts';
import { Verifier } from './verifier/verifier.ts';
import { Replanner } from './replanner/replanner.ts';
import { Tracer } from './observability/trace.ts';

export * from './types.ts';
export { ToolRegistry } from './registry/toolRegistry.ts';
export { builtinTools, evalExpression, getPath } from './tools/builtins.ts';
export { MockProvider } from './llm/mock.ts';
export { OpenRouterProvider } from './llm/openrouter.ts';
export { validatePlan } from './planner/schema.ts';
export { resolveRefs } from './executor/executor.ts';
export { Verifier } from './verifier/verifier.ts';
export { formatRun, formatTrace } from './observability/trace.ts';

/**
 * The closed loop:
 *
 *     goal -> plan -> validate -> execute -> verify -+-> answer
 *               ^                                    |
 *               +-------------- replan --------------+
 *
 * Each arrow is a place a purely-generative agent silently goes wrong, and each
 * one here is a checked boundary instead. `validate` catches malformed plans
 * before any side effect. `verify` catches confident wrong answers, which no
 * exception handler can. `replan` turns a failure into evidence and reuses the
 * work that did succeed rather than starting over.
 */
export class Orchestrator {
  private readonly llm: InstrumentedProvider;
  private readonly planner: Planner;
  private readonly executor: Executor;
  private readonly verifier: Verifier;
  private readonly replanner: Replanner;

  private readonly registry: ToolRegistry;
  private readonly config: OrchestratorConfig;

  constructor(
    registry: ToolRegistry,
    provider: LLMProvider,
    config: OrchestratorConfig = {},
  ) {
    this.registry = registry;
    this.config = config;
    this.llm = new InstrumentedProvider(provider);
    const maxSteps = config.maxSteps ?? 12;
    this.planner = new Planner(this.llm, registry, { maxSteps });
    this.executor = new Executor(registry, this.llm, {
      concurrency: config.concurrency ?? 4,
      maxStepRetries: config.maxStepRetries ?? 2,
      stepTimeoutMs: config.stepTimeoutMs ?? 30_000,
    });
    this.verifier = new Verifier(this.llm);
    this.replanner = new Replanner(this.llm, registry, maxSteps);
  }

  async run(goal: string): Promise<RunResult> {
    const tracer = new Tracer(this.config.onEvent);
    const maxReplans = this.config.maxReplans ?? 2;
    // Rebuild the executor with this run's tracer attached.
    const executor = new Executor(this.registry, this.llm, {
      concurrency: this.config.concurrency ?? 4,
      maxStepRetries: this.config.maxStepRetries ?? 2,
      stepTimeoutMs: this.config.stepTimeoutMs ?? 30_000,
      emit: (e) => tracer.emit(e),
    });

    tracer.emit({ phase: 'plan', level: 'info', msg: `planning: ${goal}` });
    const planned = await this.planner.plan(goal, (msg, data) =>
      tracer.emit({ phase: 'validate', level: 'warn', msg, data }));

    if (!planned.plan) {
      tracer.emit({ phase: 'plan', level: 'error', msg: 'no valid plan produced', data: planned.errors });
      return this.fail(goal, tracer, planned.errors.join('; '));
    }

    let plan: Plan = planned.plan;
    tracer.emit({
      phase: 'plan', level: 'info',
      msg: `plan accepted: ${plan.steps.length} steps (${planned.attempts} attempt${planned.attempts > 1 ? 's' : ''})`,
      data: plan.steps.map((s) => `${s.id}:${s.tool}`),
    });

    let carry: ExecutionState | undefined;
    let replans = 0;
    let lastDiagnosis = '';

    for (;;) {
      const state = await executor.run(plan, carry);
      const stepResults = plan.steps.map((s) => state.results.get(s.id)!).filter(Boolean);

      if (this.config.verifySteps !== false) {
        tracer.emit({ phase: 'verify', level: 'info', msg: 'verifying steps' });
        for (const step of plan.steps) {
          const r = state.results.get(step.id);
          if (!r || r.status === 'skipped') continue;
          r.verdict = await this.verifier.verifyStep(step, r);
          if (!r.verdict.passed) {
            tracer.emit({
              phase: 'verify', level: 'warn',
              msg: `step ${step.id} failed verification: ${r.verdict.reason}`,
            });
          }
        }
      }

      const finalResult = state.results.get(plan.finalStep);
      const answer = finalResult?.output;
      const stepsBad = stepResults.some(
        (r) => r.status === 'failed' || r.status === 'skipped' || r.verdict?.passed === false,
      );

      let verdict: Verdict | undefined;
      if (!stepsBad && finalResult?.status === 'ok') {
        verdict = await this.verifier.verifyGoal(goal, answer);
        tracer.emit({
          phase: 'verify', level: verdict.passed ? 'info' : 'warn',
          msg: `goal verdict: ${verdict.passed ? 'pass' : 'fail'} -- ${verdict.reason}`,
        });
      }

      if (!stepsBad && verdict?.passed) {
        tracer.emit({ phase: 'finish', level: 'info', msg: 'goal satisfied' });
        return {
          goal, success: true, answer, plan, steps: stepResults, replans, verdict,
          usage: this.llm.usage(), ms: tracer.elapsed(), events: tracer.all(),
        };
      }

      if (replans >= maxReplans) {
        tracer.emit({ phase: 'finish', level: 'error', msg: `replan budget exhausted (${maxReplans})` });
        return {
          goal, success: false, answer, plan, steps: stepResults, replans, verdict,
          usage: this.llm.usage(), ms: tracer.elapsed(), events: tracer.all(),
        };
      }

      replans++;
      tracer.emit({ phase: 'replan', level: 'warn', msg: `replan ${replans}/${maxReplans}` });
      const repaired = await this.replanner.replan(
        goal, plan, state.results, verdict && !verdict.passed ? verdict.reason : undefined,
      );
      lastDiagnosis = repaired.diagnosis;

      if (!repaired.plan) {
        tracer.emit({ phase: 'replan', level: 'error', msg: 'replan failed', data: repaired.errors });
        return {
          goal, success: false, answer, plan, steps: stepResults, replans, verdict,
          usage: this.llm.usage(), ms: tracer.elapsed(), events: tracer.all(),
        };
      }

      carry = carryOver(plan, repaired.plan, state);
      plan = repaired.plan;
      tracer.emit({
        phase: 'replan', level: 'info',
        msg: `new plan: ${plan.steps.length} steps, reusing ${carry.outputs.size} completed`,
        data: { diagnosis: lastDiagnosis },
      });
    }
  }

  private fail(goal: string, tracer: Tracer, reason: string): RunResult {
    return {
      goal, success: false,
      plan: { goal, steps: [], finalStep: '' },
      steps: [],
      replans: 0,
      verdict: { passed: false, reason, confidence: 1 },
      usage: this.llm.usage(),
      ms: tracer.elapsed(),
      events: tracer.all(),
    };
  }
}

/**
 * Carries completed work into the repaired plan.
 *
 * A step is reused only if the new plan asks for the *identical* call -- same
 * id, same tool, same arguments. Matching on id alone would silently reuse a
 * stale output for a step the replanner deliberately changed, which is a
 * particularly hard bug to see: the run succeeds with the old answer.
 */
function carryOver(oldPlan: Plan, newPlan: Plan, state: ExecutionState): ExecutionState {
  const oldById = new Map(oldPlan.steps.map((s) => [s.id, s]));
  const results = new Map<string, StepResult>();
  const outputs = new Map<string, unknown>();

  for (const step of newPlan.steps) {
    const prev = oldById.get(step.id);
    const res = state.results.get(step.id);
    if (!prev || !res || res.status !== 'ok') continue;
    if (prev.tool !== step.tool) continue;
    if (JSON.stringify(prev.args) !== JSON.stringify(step.args)) continue;
    results.set(step.id, res);
    outputs.set(step.id, res.output);
  }
  return { results, outputs };
}
