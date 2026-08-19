import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Orchestrator } from '../src/index.ts';
import { ToolRegistry } from '../src/registry/toolRegistry.ts';
import { builtinTools } from '../src/tools/builtins.ts';
import { MockProvider } from '../src/llm/mock.ts';
import { OpenRouterProvider } from '../src/llm/openrouter.ts';
import type { LLMProvider, RunResult } from '../src/types.ts';

/**
 * Eval harness.
 *
 * Two modes, measuring two different things:
 *
 *   --provider mock        deterministic. Measures the *engine*: does plan
 *                          validation catch what it should, does the DAG
 *                          executor resolve dependencies correctly, does
 *                          verification catch a wrong-tool plan, does replan
 *                          recover, is the replan budget respected. Zero cost,
 *                          zero variance, runs in CI on every push.
 *
 *   --provider openrouter  measures the *model*: plan validity on the first
 *                          attempt, step efficiency, replan rate, token cost.
 *                          Run `--repeat N` to get variance, because a single
 *                          agentic run is not a measurement.
 *
 * The distinction matters. Most agent benchmarks conflate the two and end up
 * reporting model variance as if it were system behaviour.
 */

const HERE = dirname(fileURLToPath(import.meta.url));

interface Expect {
  kind: 'number' | 'equals' | 'matches' | 'nonEmpty';
  value?: string | number;
  tolerance?: number;
}

interface Task {
  id: string;
  goal: string;
  expect: Expect;
  sideEffect?: { file: string; matches: string };
  expectReplans?: number;
  probes?: string[];
}

interface Suite {
  fixtures: { files: Record<string, string>; http: Record<string, string> };
  breakFirstAttempt: string[];
  tasks: Task[];
}

interface TaskOutcome {
  id: string;
  goal: string;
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
}

function checkAnswer(answer: unknown, expect: Expect): { ok: boolean; why: string } {
  switch (expect.kind) {
    case 'number': {
      const n = typeof answer === 'number' ? answer : Number(String(answer).match(/-?\d+(\.\d+)?/)?.[0]);
      if (!Number.isFinite(n)) return { ok: false, why: `expected a number, got ${JSON.stringify(answer)}` };
      const ok = Math.abs(n - Number(expect.value)) <= (expect.tolerance ?? 1e-9);
      return { ok, why: ok ? 'numeric match' : `expected ${expect.value}, got ${n}` };
    }
    case 'equals': {
      const ok = String(answer).trim() === String(expect.value);
      return { ok, why: ok ? 'exact match' : `expected "${expect.value}", got "${String(answer).slice(0, 80)}"` };
    }
    case 'matches': {
      const ok = new RegExp(String(expect.value)).test(String(answer));
      return { ok, why: ok ? 'pattern match' : `"${String(answer).slice(0, 80)}" does not match /${expect.value}/` };
    }
    case 'nonEmpty': {
      const ok = answer !== undefined && answer !== null && String(answer).trim().length > 0;
      return { ok, why: ok ? 'non-empty' : 'answer was empty' };
    }
  }
}

async function runTask(
  task: Task,
  suite: Suite,
  makeProvider: () => LLMProvider,
  workspace: string,
): Promise<TaskOutcome> {
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  for (const [name, content] of Object.entries(suite.fixtures.files)) {
    await writeFile(resolve(workspace, name), content, 'utf8');
  }

  const registry = new ToolRegistry().registerAll(
    builtinTools({ workspace, httpFixtures: suite.fixtures.http, allowNetwork: false }),
  );
  const orch = new Orchestrator(registry, makeProvider(), { maxReplans: 2, verifySteps: true });

  let run: RunResult;
  try {
    run = await orch.run(task.goal);
  } catch (err) {
    return {
      id: task.id, goal: task.goal, passed: false,
      reason: `orchestrator threw: ${(err as Error).message}`,
      planValid: false, steps: 0, replans: 0, verifierCaught: 0,
      ms: 0, promptTokens: 0, completionTokens: 0, llmCalls: 0,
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

  return {
    id: task.id,
    goal: task.goal,
    passed: ok,
    reason: ok ? 'ok' : checks.join('; '),
    planValid: run.plan.steps.length > 0,
    steps: run.steps.length,
    replans: run.replans,
    expectedReplans: task.expectReplans,
    // Counted from the trace, not from the final step list: after a replan the
    // steps array describes the *new* plan, so the rejection that triggered the
    // replan would otherwise vanish from the metric it is supposed to measure.
    verifierCaught: run.events.filter(
      (e) => e.phase === 'verify' && e.level === 'warn',
    ).length,
    ms: run.ms,
    promptTokens: run.usage.promptTokens,
    completionTokens: run.usage.completionTokens,
    llmCalls: run.usage.calls,
  };
}

function report(outcomes: TaskOutcome[], repeat: number): string {
  const n = outcomes.length;
  const pass = outcomes.filter((o) => o.passed).length;
  const agg = (f: (o: TaskOutcome) => number) => outcomes.reduce((a, o) => a + f(o), 0);

  const lines = [
    '',
    `${'task'.padEnd(24)} ${'result'.padEnd(6)} steps replans caught   ms   tok(in/out)  calls`,
    '-'.repeat(84),
  ];
  for (const o of outcomes) {
    lines.push(
      `${o.id.padEnd(24)} ${(o.passed ? 'PASS' : 'FAIL').padEnd(6)} ` +
      `${String(o.steps).padStart(5)} ${String(o.replans).padStart(7)} ${String(o.verifierCaught).padStart(6)} ` +
      `${String(Math.round(o.ms)).padStart(5)} ${String(o.promptTokens).padStart(6)}/${String(o.completionTokens).padEnd(5)} ${String(o.llmCalls).padStart(5)}`,
    );
    if (!o.passed) lines.push(`${' '.repeat(26)}-> ${o.reason}`);
  }

  lines.push('-'.repeat(84));
  lines.push(`task success rate  : ${pass}/${n} (${((pass / n) * 100).toFixed(1)}%)${repeat > 1 ? `  over ${repeat} repeats` : ''}`);
  lines.push(`plan validity      : ${outcomes.filter((o) => o.planValid).length}/${n}`);
  lines.push(`mean steps/task    : ${(agg((o) => o.steps) / n).toFixed(2)}`);
  lines.push(`replan rate        : ${(agg((o) => o.replans) / n).toFixed(2)} per task`);
  lines.push(`verifier rejections: ${agg((o) => o.verifierCaught)} total`);
  lines.push(`llm calls / task   : ${(agg((o) => o.llmCalls) / n).toFixed(1)}`);
  lines.push(`tokens / task      : ${Math.round(agg((o) => o.promptTokens) / n)} in, ${Math.round(agg((o) => o.completionTokens) / n)} out`);
  lines.push(`wall time / task   : ${Math.round(agg((o) => o.ms) / n)}ms`);
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (k: string, d: string) => {
    const i = argv.indexOf(`--${k}`);
    return i === -1 ? d : argv[i + 1];
  };

  const suite: Suite = JSON.parse(await readFile(resolve(HERE, 'tasks.json'), 'utf8'));
  const providerName = flag('provider', 'mock');
  const repeat = Number(flag('repeat', '1'));
  const failUnder = Number(flag('fail-under', '0'));
  const workspace = resolve(HERE, '..', 'workspace-eval');

  const makeProvider = (): LLMProvider =>
    providerName === 'openrouter'
      ? new OpenRouterProvider()
      : new MockProvider({ breakFirstAttempt: suite.breakFirstAttempt });

  console.log(`provider: ${providerName}  tasks: ${suite.tasks.length}  repeat: ${repeat}`);

  const outcomes: TaskOutcome[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const task of suite.tasks) {
      outcomes.push(await runTask(task, suite, makeProvider, workspace));
    }
  }

  const text = report(outcomes, repeat);
  console.log(text);

  const outDir = resolve(HERE, 'results');
  await mkdir(outDir, { recursive: true });
  await writeFile(
    resolve(outDir, `${providerName.replace(/[^\w]/g, '_')}.json`),
    JSON.stringify({ provider: providerName, repeat, outcomes }, null, 2),
    'utf8',
  );

  await rm(workspace, { recursive: true, force: true });

  const rate = outcomes.filter((o) => o.passed).length / outcomes.length;
  if (rate < failUnder) {
    console.error(`FAIL: success rate ${rate.toFixed(3)} < threshold ${failUnder}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
