import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

import { ToolRegistry } from '../src/registry/toolRegistry.ts';
import { builtinTools, evalExpression, getPath } from '../src/tools/builtins.ts';
import { validatePlan } from '../src/planner/schema.ts';
import { resolveRefs } from '../src/executor/executor.ts';
import { extractJSON } from '../src/llm/provider.ts';
import { Verifier } from '../src/verifier/verifier.ts';
import { MockProvider } from '../src/llm/mock.ts';
import { Orchestrator } from '../src/index.ts';
import { MemoryWorkspace } from '../src/tools/workspace.ts';
import { NodeWorkspace } from '../src/tools/nodeWorkspace.ts';

const registry = () =>
  new ToolRegistry().registerAll(
    builtinTools({ workspace: new MemoryWorkspace(), allowNetwork: false }),
  );

/* ------------------------------------------------------- expression parsing */

test('evalExpression respects precedence and associativity', () => {
  assert.equal(evalExpression('2 + 3 * 4'), 14);
  assert.equal(evalExpression('(2 + 3) * 4'), 20);
  assert.equal(evalExpression('2 ^ 3 ^ 2'), 512); // right-associative
  // Binary floating point, not a parser bug: 0.17 has no exact representation.
  assert.ok(Math.abs(evalExpression('17 / 100 * 4820') - 819.4) < 1e-9);
  assert.equal(evalExpression('-5 + 3'), -2);
  assert.equal(evalExpression('3 * -2'), -6);
  assert.equal(evalExpression('-2 ^ 2'), -4);   // unary binds looser than '^'
  assert.equal(evalExpression('(-4 + 1) * 2'), -6);
});

test('evalExpression rejects code instead of running it', () => {
  // The expression comes from a language model. If this ever reaches eval(),
  // a hallucination becomes remote code execution.
  assert.throws(() => evalExpression('process.exit(1)'), /unexpected token/);
  assert.throws(() => evalExpression('1 + (2'), /unbalanced/);
  assert.throws(() => evalExpression('1 / 0'), /division by zero/);
});

/* ------------------------------------------------------------ path handling */

test('getPath walks objects and arrays', () => {
  const data = { user: { tags: ['a', 'b'] }, items: [{ id: 7 }] };
  assert.equal(getPath(data, 'user.tags[1]'), 'b');
  assert.equal(getPath(data, 'items[0].id'), 7);
  assert.deepEqual(getPath(data, ''), data);
  assert.throws(() => getPath(data, 'user.missing'), /undefined/);
});

/* ------------------------------------------------------- reference resolving */

test('a whole-string reference preserves the value type', () => {
  const outputs = new Map<string, unknown>([['s1', 42], ['s2', { a: 1 }]]);
  assert.equal(resolveRefs('{{s1}}', outputs), 42);
  assert.deepEqual(resolveRefs('{{s2}}', outputs), { a: 1 });
  // Interpolated into surrounding text it becomes a string, as it must.
  assert.equal(resolveRefs('value is {{s1}}', outputs), 'value is 42');
});

test('references reach into JSON returned as text', () => {
  const outputs = new Map<string, unknown>([['s1', '{"name":"Ada"}']]);
  assert.equal(resolveRefs('{{s1.name}}', outputs), 'Ada');
});

test('an unresolvable reference fails loudly', () => {
  assert.throws(() => resolveRefs('{{nope}}', new Map()), /has no value/);
});

/* ---------------------------------------------------------- plan validation */

test('validatePlan accepts a well-formed DAG and derives dependencies', () => {
  const r = validatePlan(
    {
      goal: 'g',
      steps: [
        { id: 's1', tool: 'calculator', args: { expression: '1+1' }, dependsOn: [] },
        // dependsOn omitted on purpose: it must be inferred from the {{s1}} ref.
        { id: 's2', tool: 'string_transform', args: { text: '{{s1}}', op: 'upper' } },
      ],
      finalStep: 's2',
    },
    registry(), 12,
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.plan!.steps[1].dependsOn, ['s1']);
});

test('validatePlan rejects hallucinated tools with a repairable message', () => {
  const r = validatePlan(
    { goal: 'g', steps: [{ id: 's1', tool: 'send_email', args: {} }], finalStep: 's1' },
    registry(), 12,
  );
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /unknown tool "send_email"/);
  assert.match(r.errors.join(' '), /Use only:/); // tells the model what is legal
});

test('validatePlan rejects cycles', () => {
  const r = validatePlan(
    {
      goal: 'g',
      steps: [
        { id: 's1', tool: 'string_transform', args: { text: '{{s2}}', op: 'upper' } },
        { id: 's2', tool: 'string_transform', args: { text: '{{s1}}', op: 'lower' } },
      ],
      finalStep: 's2',
    },
    registry(), 12,
  );
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /cycle/);
});

test('validatePlan rejects dangling references and bad final steps', () => {
  const r = validatePlan(
    {
      goal: 'g',
      steps: [{ id: 's1', tool: 'string_transform', args: { text: '{{ghost}}', op: 'upper' } }],
      finalStep: 's9',
    },
    registry(), 12,
  );
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /depends on "ghost"/);
  assert.match(r.errors.join(' '), /finalStep "s9"/);
});

test('validatePlan enforces a step ceiling', () => {
  const steps = Array.from({ length: 20 }, (_, i) => ({
    id: `s${i}`, tool: 'calculator', args: { expression: '1+1' }, dependsOn: [],
  }));
  const r = validatePlan({ goal: 'g', steps, finalStep: 's0' }, registry(), 12);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /limit is 12/);
});

test('argument validation catches wrong names and wrong types', () => {
  const reg = registry();
  assert.match(reg.validateArgs('calculator', { expr: '1+1' }).join(' '), /unknown arg "expr"/);
  assert.match(reg.validateArgs('calculator', {}).join(' '), /missing required arg "expression"/);
  assert.match(reg.validateArgs('calculator', { expression: 5 }).join(' '), /should be string/);
  // Unresolved template refs have no knowable type yet, so they must pass.
  assert.deepEqual(reg.validateArgs('calculator', { expression: '{{s1}}' }), []);
});

/* --------------------------------------------------------------- JSON rescue */

test('extractJSON survives fences, prose and trailing commentary', () => {
  assert.deepEqual(extractJSON('Sure!\n```json\n{"a":1}\n```\nHope that helps'), { a: 1 });
  assert.deepEqual(extractJSON('{"a":{"b":[1,2]}} trailing'), { a: { b: [1, 2] } });
  // Braces inside strings must not close the object early.
  assert.deepEqual(extractJSON('{"a":"} not the end"}'), { a: '} not the end' });
  assert.throws(() => extractJSON('no json here'), /no JSON object/);
});

/* ------------------------------------------------------------- verification */

test('structural verification rejects empty, error-shaped and non-numeric output', () => {
  assert.equal(Verifier.structural('', 'anything')!.passed, false);
  assert.equal(Verifier.structural('Error: nope', 'anything')!.passed, false);
  assert.equal(Verifier.structural('no digits here', 'the total')!.passed, false);
  assert.equal(Verifier.structural('the total is 46', 'the total'), null); // inconclusive -> escalate
});

/* -------------------------------------------------------- filesystem sandbox */

test('file tools refuse to escape the workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-'));
  try {
    const reg = new ToolRegistry().registerAll(
      builtinTools({ workspace: new NodeWorkspace(dir) }),
    );
    const ctx = { llm: new MockProvider(), log: () => {} };
    const read = reg.get('read_file')!;
    await assert.rejects(read.run({ path: '../../secrets.txt' }, ctx), /escapes the workspace/);
    await assert.rejects(read.run({ path: resolve(dir, 'x.txt') }, ctx), /absolute paths/);
    // Backslashes are separators too, and a check that only knows about "/"
    // would wave this straight through on Windows.
    await assert.rejects(read.run({ path: '..\\..\\secrets.txt' }, ctx), /escapes the workspace/);

    await writeFile(join(dir, 'ok.txt'), 'hello', 'utf8');
    assert.equal(await read.run({ path: 'ok.txt' }, ctx), 'hello');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------------------------- end-to-end */

test('orchestrator runs a multi-step plan with a mutating final step', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-e2e-'));
  try {
    await writeFile(join(dir, 'data.csv'), 'a,10\nb,20\nc,12\n', 'utf8');
    const reg = new ToolRegistry().registerAll(builtinTools({ workspace: new NodeWorkspace(dir), allowNetwork: false }));
    const orch = new Orchestrator(reg, new MockProvider(), { maxReplans: 1 });

    const run = await orch.run('Sum the numbers in data.csv and write the total to out.txt');
    assert.equal(run.success, true, run.steps.map((s) => `${s.stepId}:${s.status}:${s.error ?? ''}`).join(' | '));
    assert.equal((await readFile(join(dir, 'out.txt'), 'utf8')).trim(), '42');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a verifier rejection triggers exactly one replan and then succeeds', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-replan-'));
  try {
    await writeFile(join(dir, 'data.csv'), 'a,10\nb,20\nc,12\n', 'utf8');
    const goal = 'What is the average of the numbers in data.csv';
    const reg = new ToolRegistry().registerAll(builtinTools({ workspace: new NodeWorkspace(dir), allowNetwork: false }));
    const orch = new Orchestrator(reg, new MockProvider({ breakFirstAttempt: [goal] }), { maxReplans: 2 });

    const run = await orch.run(goal);
    assert.equal(run.success, true, JSON.stringify(run.steps));
    assert.equal(run.replans, 1);
    assert.equal(run.answer, 14);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the replan budget is a hard stop, not a suggestion', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-budget-'));
  try {
    const reg = new ToolRegistry().registerAll(builtinTools({ workspace: new NodeWorkspace(dir), allowNetwork: false }));
    // The file does not exist, so every plan the mock can produce fails. The
    // run must terminate inside the budget rather than replanning forever.
    const orch = new Orchestrator(reg, new MockProvider(), { maxReplans: 2 });
    const run = await orch.run('Read missing.txt');
    assert.equal(run.success, false);
    assert.ok(run.replans <= 2, `replans=${run.replans} exceeded the budget`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
