import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Verifier } from '../src/verifier/verifier.ts';
import { Planner } from '../src/planner/planner.ts';
import { MockProvider } from '../src/llm/mock.ts';
import { ToolRegistry } from '../src/registry/toolRegistry.ts';
import { builtinTools } from '../src/tools/builtins.ts';
import { MemoryWorkspace } from '../src/tools/workspace.ts';
import { NodeWorkspace } from '../src/tools/nodeWorkspace.ts';
import type { LLMMessage, LLMProvider, LLMResponse, PlanStep, StepResult } from '../src/types.ts';
import { SUITE, checkAnswer } from '../evals/suite.ts';
import { runTask, summarize, makeRegistry } from '../evals/harness.ts';
import { BASELINES, DEFAULT_VARIANT, normalizeVariant, ALL_TOOLS } from '../evals/variants.ts';

/*
 * The knobs the hosted harness exposes are only worth exposing if turning them
 * actually changes what the engine does. These tests pin that down, so a
 * refactor cannot quietly make every variant on the leaderboard identical while
 * the page keeps reporting differences.
 */

const step = (over: Partial<PlanStep> = {}): PlanStep =>
  ({ id: 's1', tool: 'string_transform', args: {}, dependsOn: [], ...over });

const result = (over: Partial<StepResult> = {}): StepResult =>
  ({ stepId: 's1', tool: 'string_transform', status: 'ok', attempts: 1, ms: 1, ...over });

/** Records every prompt it is shown, and never says anything useful. */
class SpyProvider implements LLMProvider {
  readonly name = 'spy';
  readonly seen: LLMMessage[][] = [];
  async complete(messages: LLMMessage[]): Promise<LLMResponse> {
    this.seen.push(messages);
    return { text: '{"passed": true, "reason": "spy", "confidence": 1}', promptTokens: 0, completionTokens: 0 };
  }
}

/* ------------------------------------------------------------ verifier modes */

test("verifier 'off' passes output that 'full' would reject", async () => {
  const spy = new SpyProvider();
  const wrong = result({ output: 'THE GOAL, SHOUTED BACK AT YOU' });
  const spec = step({ expects: 'the numeric average' });

  const off = await new Verifier(spy, 'off').verifyStep(spec, wrong);
  assert.equal(off.passed, true);
  assert.equal(off.confidence, 0, 'a pass nothing checked must not claim confidence');
  assert.equal(spy.seen.length, 0, "'off' must not call the model at all");
});

test("verifier 'structural' keeps the free checks but never calls the judge", async () => {
  const spy = new SpyProvider();
  const v = new Verifier(spy, 'structural');

  // Still caught, because catching these costs nothing.
  assert.equal((await v.verifyStep(step({ expects: 'anything' }), result({ output: '' }))).passed, false);
  assert.equal((await v.verifyStep(step({ expects: 'a total' }), result({ output: 'no digits here' }))).passed, false);
  assert.equal(
    (await v.verifyStep(step({ expects: 'x' }), result({ output: 'Error: boom' }))).passed,
    false,
  );

  // Not caught: well-formed output answering the wrong question is a judgement
  // call, and that is exactly the thing this mode gives up.
  const slipped = await v.verifyStep(step({ expects: 'the capital of France' }), result({ output: 'Berlin' }));
  assert.equal(slipped.passed, true);
  assert.ok(slipped.confidence < 0.5, 'an unjudged pass must be low confidence');
  assert.equal(spy.seen.length, 0, "'structural' must not call the model");
});

test("a step that threw is a failure even with the verifier off", async () => {
  const v = await new Verifier(new SpyProvider(), 'off')
    .verifyStep(step(), result({ status: 'failed', error: 'boom' }));
  assert.equal(v.passed, false, 'turning verification off must not hide a crash');
  assert.equal(v.reason, 'boom');
});

test("verifier 'full' does reach the judge", async () => {
  const spy = new SpyProvider();
  await new Verifier(spy, 'full').verifyStep(step({ expects: 'the capital of France' }), result({ output: 'Berlin' }));
  assert.equal(spy.seen.length, 1);
  assert.ok(spy.seen[0][0].content.includes('<<VERIFIER>>'));
});

/* ----------------------------------------------------------- planner prompt */

test('a custom planner prompt replaces the built-in one', async () => {
  const spy = new SpyProvider();
  const reg = new ToolRegistry().registerAll(
    builtinTools({ workspace: new MemoryWorkspace(), allowNetwork: false }),
  );
  const marker = 'CUSTOM PROMPT UNDER TEST';

  await new Planner(spy, reg, { systemPrompt: marker, maxRepairs: 0 }).plan('anything');
  assert.equal(spy.seen[0][0].content, marker);

  // Blank means "use the default", not "send an empty system message".
  const spy2 = new SpyProvider();
  await new Planner(spy2, reg, { systemPrompt: '   ', maxRepairs: 0 }).plan('anything');
  assert.ok(spy2.seen[0][0].content.includes('<<PLANNER>>'));
});

/* --------------------------------------------------- untrusted variant input */

test('normalizeVariant clamps hostile input instead of trusting it', () => {
  const v = normalizeVariant({
    id: '../../etc/passwd',
    name: 'x'.repeat(500),
    provider: 'definitely-not-a-provider',
    tools: ['calculator', 'rm_rf', 'read_file'],
    tasks: ['arith-percent', 'exfiltrate'],
    maxSteps: 99999,
    concurrency: -4,
    maxReplans: 1e9,
    stepTimeoutMs: 60 * 60 * 1000,
    plannerSystemPrompt: 'p'.repeat(100_000),
    verifierMode: 'yolo',
  });

  assert.ok(!v.id.includes('/') && !v.id.includes('.'), `id was not sanitised: ${v.id}`);
  assert.ok(v.name.length <= 60);
  assert.equal(v.provider, 'mock');
  assert.deepEqual(v.tools, ['calculator', 'read_file'], 'unknown tools must be dropped');
  assert.deepEqual(v.tasks, ['arith-percent'], 'unknown task ids must be dropped');
  assert.ok(v.maxSteps <= 24 && v.maxSteps >= 1);
  assert.ok(v.concurrency >= 1 && v.concurrency <= 8);
  assert.ok(v.maxReplans <= 5);
  assert.ok(v.stepTimeoutMs <= 30_000);
  assert.ok(v.plannerSystemPrompt.length <= 8000);
  assert.equal(v.verifierMode, 'full');
  assert.equal(v.builtin, false, 'nothing arriving over HTTP may claim to be a shipped baseline');
});

test('an empty tool or task selection falls back rather than producing a dead run', () => {
  const v = normalizeVariant({ tools: [], tasks: [] });
  assert.equal(v.tools.length, ALL_TOOLS.length);
  assert.equal(v.tasks.length, SUITE.tasks.length);
});

test('the registry only ever exposes the tools a variant selected', () => {
  const reg = makeRegistry({ ...DEFAULT_VARIANT, tools: ['calculator', 'read_file'] }, new MemoryWorkspace());
  assert.deepEqual(reg.names(), ['calculator', 'read_file']);
  // The planner prompt is built from the registry, so a dropped tool is
  // genuinely invisible to the model rather than merely blocked at call time.
  assert.ok(!reg.describe().includes('write_file'));
});

test('the hosted harness never enables outbound network access', async () => {
  const reg = makeRegistry(DEFAULT_VARIANT, new MemoryWorkspace());
  const http = reg.get('http_get')!;
  const log = () => {};
  // A fixture URL is served.
  const fixture = Object.keys(SUITE.fixtures.http)[0];
  assert.ok(String(await http.run({ url: fixture }, { llm: new SpyProvider(), log })).includes('Ada'));
  // Anything else is refused rather than fetched.
  await assert.rejects(
    () => http.run({ url: 'https://example.org/whatever' }, { llm: new SpyProvider(), log }),
    /network disabled/,
  );
});

/* ------------------------------------------------------------------ grading */

test('checkAnswer grades with code, not vibes', () => {
  assert.equal(checkAnswer(819.4, { kind: 'number', value: 819.4, tolerance: 0.001 }).ok, true);
  assert.equal(checkAnswer('the answer is 819.4', { kind: 'number', value: 819.4, tolerance: 0.001 }).ok, true);
  assert.equal(checkAnswer('none at all', { kind: 'number', value: 819.4 }).ok, false);
  assert.equal(checkAnswer('Ada Lovelace', { kind: 'equals', value: 'Ada Lovelace' }).ok, true);
  assert.equal(checkAnswer('ada lovelace', { kind: 'equals', value: 'Ada Lovelace' }).ok, false);
  assert.equal(checkAnswer('   ', { kind: 'nonEmpty' }).ok, false);
});

/* ------------------------------------------------- the baselines differ, really */

test('every shipped baseline is a valid, distinct configuration', () => {
  const ids = BASELINES.map((b) => b.id);
  assert.equal(new Set(ids).size, ids.length, 'baseline ids must be unique');
  for (const b of BASELINES) {
    assert.ok(b.claim, `${b.id} has no stated claim, so nothing says what it is for`);
    assert.ok(b.tools.every((t) => (ALL_TOOLS as readonly string[]).includes(t)), `${b.id} names a tool that does not exist`);
    assert.ok(b.tasks.every((t) => SUITE.tasks.some((s) => s.id === t)), `${b.id} names a task that does not exist`);
  }
});

test('turning verification off lets a wrong answer through, and the grader catches it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-nover-'));
  try {
    const task = SUITE.tasks.find((t) => t.id === 'replan-recovery')!;
    const variant = BASELINES.find((b) => b.id === 'no-verifier')!;
    const outcome = await runTask(task, { variant, workspace: new NodeWorkspace(dir), includeRun: true });

    // This is the whole point of the baseline: the run is happy, the answer is
    // garbage, and only an external check notices.
    assert.equal(outcome.run!.success, true, 'the run should believe it succeeded');
    assert.equal(outcome.passed, false, 'the grader should disagree');
    assert.equal(outcome.replans, 0, 'nothing was rejected, so nothing was repaired');
    assert.match(outcome.answer, /AVERAGE/, `expected the echoed goal, got: ${outcome.answer}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the reference baseline recovers from the same wrong plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-ref-'));
  try {
    const task = SUITE.tasks.find((t) => t.id === 'replan-recovery')!;
    const variant = BASELINES.find((b) => b.id === 'reference')!;
    const outcome = await runTask(task, { variant, workspace: new NodeWorkspace(dir), includeRun: true });

    assert.equal(outcome.passed, true, outcome.reason);
    assert.equal(outcome.replans, 1);
    assert.equal(outcome.verifierCaught, 1);

    // The trace has to carry a plan object per attempt, because the UI rebuilds
    // the discarded attempt from it -- a summary string would not be enough.
    const snapshots = outcome.run!.events.filter(
      (e) => e.data && typeof e.data === 'object' && 'plan' in (e.data as object),
    );
    assert.equal(snapshots.length, 2, 'expected a plan snapshot for each attempt');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('summarize reports what the leaderboard claims it reports', () => {
  const s = summarize([
    { passed: true, planValid: true, steps: 2, replans: 0, verifierCaught: 0, ms: 10, promptTokens: 100, completionTokens: 10, llmCalls: 3 },
    { passed: false, planValid: true, steps: 4, replans: 2, verifierCaught: 1, ms: 30, promptTokens: 300, completionTokens: 30, llmCalls: 5 },
  ] as never);
  assert.equal(s.passed, 1);
  assert.equal(s.successRate, 0.5);
  assert.equal(s.planValidity, 1);
  assert.equal(s.meanSteps, 3);
  assert.equal(s.replanRate, 1);
  assert.equal(s.verifierCaught, 1);
  assert.equal(s.llmCallsPerTask, 4);
  assert.equal(s.totalMs, 40);
});
