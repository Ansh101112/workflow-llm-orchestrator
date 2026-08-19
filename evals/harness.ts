// One task, one variant, one measured outcome.
//
// This module is the only place a task actually runs. The CLI (evals/run.ts),
// CI, and the web API all call into here, which is the point: the number shown
// on the website and the number gating CI come from the same code path, not
// from two implementations that agree until they quietly stop agreeing.

import { readFile, writeFile, mkdir, rm, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Orchestrator } from '../src/index.ts';
import { ToolRegistry } from '../src/registry/toolRegistry.ts';
import { builtinTools } from '../src/tools/builtins.ts';
import { MockProvider } from '../src/llm/mock.ts';
import { OpenRouterProvider } from '../src/llm/openrouter.ts';
import type { LLMProvider, RunResult } from '../src/types.ts';
import { SUITE, checkAnswer, type Task } from './suite.ts';
import type { Variant } from './variants.ts';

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
  workspace: { path: string; content: string }[];
  // Full detail: plan, every step, every trace event. Populated for the UI.
  run?: RunResult;
}

export interface RunTaskOptions {
  variant: Variant;
  // A writable directory. Wiped and re-seeded with the fixtures before each run.
  workspace: string;
  // Supplied per-request by the web API; the CLI reads the environment instead.
  apiKey?: string;
  // Keep the full RunResult on the outcome. The CLI does not need it.
  includeRun?: boolean;
}

const MAX_FILE_PREVIEW = 4000;

export function makeProvider(variant: Variant, apiKey?: string): LLMProvider {
  if (variant.provider === 'openrouter') {
    return new OpenRouterProvider(
      variant.model || undefined,
      apiKey || process.env.OPENROUTER_API_KEY || '',
    );
  }
  return new MockProvider({ breakFirstAttempt: SUITE.breakFirstAttempt });
}

export function makeRegistry(variant: Variant, workspace: string): ToolRegistry {
  const all = builtinTools({
    workspace,
    httpFixtures: SUITE.fixtures.http,
    // Not negotiable on the hosted harness. Goals are visitor-supplied, and a
    // tool that will GET any URL handed to it is an open proxy.
    allowNetwork: false,
  });
  return new ToolRegistry().registerAll(all.filter((t) => variant.tools.includes(t.name)));
}

export async function seedWorkspace(workspace: string): Promise<void> {
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  for (const [name, content] of Object.entries(SUITE.fixtures.files)) {
    await writeFile(resolve(workspace, name), content, 'utf8');
  }
}

async function snapshotWorkspace(workspace: string): Promise<{ path: string; content: string }[]> {
  try {
    const names = await readdir(workspace);
    const out: { path: string; content: string }[] = [];
    for (const name of names.sort()) {
      try {
        const content = await readFile(resolve(workspace, name), 'utf8');
        out.push({
          path: name,
          content: content.length > MAX_FILE_PREVIEW
            ? `${content.slice(0, MAX_FILE_PREVIEW)}\n...[truncated]`
            : content,
        });
      } catch {
        // A directory, or not text. Not worth reporting either way.
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function render(v: unknown, max = 400): string {
  if (v === undefined) return '(none)';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}

export async function runTask(task: Task, opts: RunTaskOptions): Promise<TaskOutcome> {
  const { variant, workspace } = opts;
  await seedWorkspace(workspace);

  const registry = makeRegistry(variant, workspace);
  const orch = new Orchestrator(registry, makeProvider(variant, opts.apiKey), {
    maxReplans: variant.maxReplans,
    maxSteps: variant.maxSteps,
    maxStepRetries: variant.maxStepRetries,
    maxPlanRepairs: variant.maxPlanRepairs,
    stepTimeoutMs: variant.stepTimeoutMs,
    concurrency: variant.concurrency,
    verifySteps: variant.verifySteps,
    verifierMode: variant.verifierMode,
    plannerSystemPrompt: variant.plannerSystemPrompt || undefined,
  });

  const base = {
    id: task.id,
    goal: task.goal,
    probes: task.probes,
    expectedReplans: task.expectReplans,
  };

  let run: RunResult;
  try {
    run = await orch.run(task.goal);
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
      const content = await readFile(resolve(workspace, task.sideEffect.file), 'utf8');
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

  const files = await snapshotWorkspace(workspace);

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
    workspace: files,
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
