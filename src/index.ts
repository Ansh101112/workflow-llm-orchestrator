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
export {
  MemoryWorkspace, safePath, safeDir,
  type Workspace, type WorkspaceFile,
} from './tools/workspace.ts';
export { MockProvider } from './llm/mock.ts';
export { OpenRouterProvider } from './llm/openrouter.ts';
export { validatePlan } from './planner/schema.ts';
export { resolveRefs } from './executor/executor.ts';
export { Verifier, type VerifierMode, VERIFIER_SYSTEM_PROMPT } from './verifier/verifier.ts';
export { Planner, PLANNER_SYSTEM_PROMPT } from './planner/planner.ts';
export { Replanner, REPLANNER_SYSTEM_PROMPT } from './replanner/replanner.ts';
export { formatRun, formatTrace } from './observability/trace.ts';

// This is the main class that ties everything together.
//
// The loop:
//
//   goal -> plan -> validate -> execute -> verify -+-> answer
//             ^                                    |
//             +-------------- replan --------------+
//
// Why each stage exists:
//   validate  catches a broken plan before we run anything
//   verify    catches an answer that ran fine but is actually wrong
//   replan    fixes what failed, and keeps the steps that already worked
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
    this.planner = new Planner(this.llm, registry, {
      maxSteps,
      maxRepairs: config.maxPlanRepairs,
      systemPrompt: config.plannerSystemPrompt,
    });
    this.executor = new Executor(registry, this.llm, {
      concurrency: config.concurrency ?? 4,
      maxStepRetries: config.maxStepRetries ?? 2,
      stepTimeoutMs: config.stepTimeoutMs ?? 30_000,
    });
    this.verifier = new Verifier(this.llm, config.verifierMode ?? 'full', config.verifierSystemPrompt);
    this.replanner = new Replanner(this.llm, registry, maxSteps, config.replannerSystemPrompt);
  }

  async run(goal: string): Promise<RunResult> {
    const tracer = new Tracer(this.config.onEvent);
    const maxReplans = this.config.maxReplans ?? 2;
    // Rebuild the executor so it logs into this run's tracer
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
      // The whole plan, not a summary of it. A trace you cannot reconstruct the
      // run from is decoration.
      data: { plan, attempts: planned.attempts },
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
        data: { plan, diagnosis: lastDiagnosis, carried: [...carry.outputs.keys()] },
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

// After a replan, figure out which finished steps we can keep instead of
// running again.
//
// A step is only reused if the new plan asks for the exact same call:
// same id, same tool, same args. Checking just the id would be a nasty bug --
// if the replanner changed a step's args, we'd hand back the OLD output and
// the run would "succeed" with a stale answer.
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
