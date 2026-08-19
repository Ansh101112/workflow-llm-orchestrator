// One task, one variant, one measured outcome.
//
// This module is the only place a task actually runs. The CLI, CI, and the
// website all call into here, which is the point: the number in the browser and
// the number gating CI come from the same code path, not from two
// implementations that agree until they quietly stop agreeing.
//
// It imports nothing from node:*. The filesystem arrives as a Workspace, so the
// browser hands it a Map and the CLI hands it a directory, and neither one gets
// its own copy of the harness.

import { Orchestrator } from '../src/index.ts';
import { ToolRegistry } from '../src/registry/toolRegistry.ts';
import { builtinTools } from '../src/tools/builtins.ts';
import { MockProvider } from '../src/llm/mock.ts';
import { OpenRouterProvider } from '../src/llm/openrouter.ts';
import type { Workspace, WorkspaceFile } from '../src/tools/workspace.ts';
import type { LLMProvider, RunResult } from '../src/types.ts';
import { SUITE, checkAnswer, type Task } from './suite.ts';
import { fixturesFor, type Variant } from './variants.ts';

export interface TaskOutcome {
  id: string;
  goal: string;
  probes: string[];
  passed: boolean;
  reason: string;
  planValid: boolean;
  steps: number;
  replans: number;
  expectedReplans?: number;
  verifierCaught: number;
  ms: number;
  promptTokens: number;
  completionTokens: number;
  llmCalls: number;
  // The answer, rendered for display.
  answer: string;
  // Files the run left behind, so a side effect can be shown rather than claimed.
  workspace: WorkspaceFile[];
  // Full detail: plan, every step, every trace event. Populated for the UI.
  run?: RunResult;
}

export interface RunTaskOptions {
  variant: Variant;
  // Wiped and re-seeded with the fixtures before each run.
  workspace: Workspace;
  // Supplied per-run by the caller; the CLI falls back to the environment.
  apiKey?: string;
  // Keep the full RunResult on the outcome. The CLI does not need it.
  includeRun?: boolean;
}

export function makeProvider(variant: Variant, apiKey?: string): LLMProvider {
  if (variant.provider === 'openrouter') {
    return new OpenRouterProvider(variant.model || undefined, apiKey || undefined);
  }
  return new MockProvider({ breakFirstAttempt: SUITE.breakFirstAttempt });
}

export function makeRegistry(variant: Variant, workspace: Workspace): ToolRegistry {
  const all = builtinTools({
    workspace,
    httpFixtures: SUITE.fixtures.http,
    // Not negotiable on the hosted harness. Goals are visitor-supplied, and a
    // tool that will GET any URL handed to it is an open proxy.
    allowNetwork: false,
  });
  return new ToolRegistry().registerAll(all.filter((t) => variant.tools.includes(t.name)));
}

export function orchestratorFor(variant: Variant, workspace: Workspace, apiKey?: string): Orchestrator {
  return new Orchestrator(makeRegistry(variant, workspace), makeProvider(variant, apiKey), {
    maxReplans: variant.maxReplans,
    maxSteps: variant.maxSteps,
    maxStepRetries: variant.maxStepRetries,
    maxPlanRepairs: variant.maxPlanRepairs,
    stepTimeoutMs: variant.stepTimeoutMs,
    concurrency: variant.concurrency,
    verifySteps: variant.verifySteps,
    verifierMode: variant.verifierMode,
    plannerSystemPrompt: variant.plannerSystemPrompt || undefined,
    verifierSystemPrompt: variant.verifierSystemPrompt || undefined,
    replannerSystemPrompt: variant.replannerSystemPrompt || undefined,
  });
}

export function render(v: unknown, max = 400): string {
  if (v === undefined) return '(none)';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export async function runTask(task: Task, opts: RunTaskOptions): Promise<TaskOutcome> {
  const { variant, workspace } = opts;
  // Every task starts from the same clean workspace, so no run can be
  // contaminated by the one before it. Files the variant brought are seeded
  // alongside the suite's own.
  await workspace.reset(fixturesFor(variant));

  const base = {
    id: task.id,
    goal: task.goal,
    probes: task.probes,
    expectedReplans: task.expectReplans,
  };

  let run: RunResult;
  try {
    run = await orchestratorFor(variant, workspace, opts.apiKey).run(task.goal);
  } catch (err) {
    return {
      ...base,
      passed: false,
      reason: `orchestrator threw: ${(err as Error).message}`,
      planValid: false, steps: 0, replans: 0, verifierCaught: 0,
      ms: 0, promptTokens: 0, completionTokens: 0, llmCalls: 0,
      answer: '(none)', workspace: [],
    };
  }

  const checks: string[] = [];
  let ok = run.success;
  if (!ok) checks.push('run reported failure');

  const answerCheck = checkAnswer(run.answer, task.expect);
  if (!answerCheck.ok) {
    ok = false;
    checks.push(answerCheck.why);
  }

  if (task.sideEffect) {
    try {
      const content = await workspace.read(task.sideEffect.file);
      if (!new RegExp(task.sideEffect.matches).test(content.trim())) {
        ok = false;
        checks.push(`${task.sideEffect.file} contains "${content.trim()}", expected /${task.sideEffect.matches}/`);
      }
    } catch {
      ok = false;
      checks.push(`side-effect file ${task.sideEffect.file} was not written`);
    }
  }

  if (task.expectReplans !== undefined && run.replans !== task.expectReplans) {
    ok = false;
    checks.push(`expected ${task.expectReplans} replan(s), observed ${run.replans}`);
  }

  return {
    ...base,
    passed: ok,
    reason: ok ? answerCheck.why : checks.join('; '),
    planValid: run.plan.steps.length > 0,
    steps: run.steps.length,
    replans: run.replans,
    // Counted from the trace, not from the final step list: after a replan the
    // steps array describes the NEW plan, so the rejection that caused the
    // replan would otherwise vanish from the metric meant to measure it.
    verifierCaught: run.events.filter((e) => e.phase === 'verify' && e.level === 'warn').length,
    ms: run.ms,
    promptTokens: run.usage.promptTokens,
    completionTokens: run.usage.completionTokens,
    llmCalls: run.usage.calls,
    answer: render(run.answer),
    workspace: await workspace.snapshot(),
    run: opts.includeRun ? run : undefined,
  };
}

/* ------------------------------------------------------------------ */

export interface Scorecard {
  tasks: number;
  passed: number;
  successRate: number;
  planValidity: number;
  meanSteps: number;
  replanRate: number;
  verifierCaught: number;
  llmCallsPerTask: number;
  promptTokensPerTask: number;
  completionTokensPerTask: number;
  msPerTask: number;
  totalMs: number;
}

export function summarize(outcomes: TaskOutcome[]): Scorecard {
  const n = Math.max(1, outcomes.length);
  const sum = (f: (o: TaskOutcome) => number) => outcomes.reduce((a, o) => a + f(o), 0);
  const passed = outcomes.filter((o) => o.passed).length;
  return {
    tasks: outcomes.length,
    passed,
    successRate: passed / n,
    planValidity: outcomes.filter((o) => o.planValid).length / n,
    meanSteps: sum((o) => o.steps) / n,
    replanRate: sum((o) => o.replans) / n,
    verifierCaught: sum((o) => o.verifierCaught),
    llmCallsPerTask: sum((o) => o.llmCalls) / n,
    promptTokensPerTask: sum((o) => o.promptTokens) / n,
    completionTokensPerTask: sum((o) => o.completionTokens) / n,
    msPerTask: sum((o) => o.ms) / n,
    totalMs: sum((o) => o.ms),
  };
}
