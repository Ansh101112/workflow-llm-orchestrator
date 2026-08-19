import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MemoryWorkspace, safePath, safeDir, type Workspace } from '../src/tools/workspace.ts';
import { NodeWorkspace } from '../src/tools/nodeWorkspace.ts';

/*
 * There are two Workspace implementations and one set of rules. The rules are
 * the sandbox, so the two must not be allowed to drift: every behavioural test
 * below runs against both, and a change that loosens one and not the other
 * fails here rather than in production.
 */

/* ---------------------------------------------------------- the rules alone */

test('safePath rejects everything that leaves the sandbox', () => {
  for (const bad of ['../secrets', '../../etc/passwd', '/etc/passwd', 'C:/Windows/win.ini', '..\\..\\secrets', 'a/../../b']) {
    assert.throws(() => safePath(bad), /absolute paths|escapes the workspace/, `allowed: ${bad}`);
  }
  for (const bad of ['', '   ', 42, null, undefined, {}]) {
    assert.throws(() => safePath(bad as never), /non-empty string|must name a file/);
  }
});

test('safePath normalises without ever letting the path climb out', () => {
  assert.equal(safePath('a/../b.txt'), 'b.txt');       // never left, so it is fine
  assert.equal(safePath('./notes.md'), 'notes.md');
  assert.equal(safePath('a//b/./c.txt'), 'a/b/c.txt');
  assert.equal(safePath('sub\\file.txt'), 'sub/file.txt');
  assert.equal(safeDir('.'), '');
  assert.equal(safeDir(undefined), '');
});

/* -------------------------------------------------- both backends, same rules */

const backends: { name: string; make: () => Promise<{ ws: Workspace; done: () => Promise<void> }> }[] = [
  {
    name: 'MemoryWorkspace',
    make: async () => ({ ws: new MemoryWorkspace(), done: async () => {} }),
  },
  {
    name: 'NodeWorkspace',
    make: async () => {
      const dir = await mkdtemp(join(tmpdir(), 'wf-ws-'));
      const ws = new NodeWorkspace(dir);
      await ws.reset();
      return { ws, done: () => rm(dir, { recursive: true, force: true }) };
    },
  },
];

for (const backend of backends) {
  test(`${backend.name}: round-trips, lists, resets and snapshots`, async () => {
    const { ws, done } = await backend.make();
    try {
      await ws.write('out.txt', '46');
      assert.equal(await ws.read('out.txt'), '46');

      // Parent directories are created rather than being an error.
      await ws.write('deep/nested/file.txt', 'hi');
      assert.equal(await ws.read('deep/nested/file.txt'), 'hi');

      // Listing shows the directory name once, not its contents.
      const top = await ws.list('.');
      assert.deepEqual(top, ['deep', 'out.txt']);

      await ws.reset({ 'data.csv': 'a,1\nb,2\n' });
      assert.deepEqual(await ws.list('.'), ['data.csv'], 'reset must clear what was there');
      await assert.rejects(() => ws.read('out.txt'));

      const snap = await ws.snapshot();
      assert.deepEqual(snap.map((f) => f.path), ['data.csv']);
      assert.equal(snap[0].content, 'a,1\nb,2\n');
    } finally {
      await done();
    }
  });

  test(`${backend.name}: refuses to escape`, async () => {
    const { ws, done } = await backend.make();
    try {
      await assert.rejects(() => ws.read('../../secrets.txt'), /escapes the workspace/);
      await assert.rejects(() => ws.write('../evil.txt', 'x'), /escapes the workspace/);
      await assert.rejects(() => ws.read('/etc/passwd'), /absolute paths/);
      await assert.rejects(() => ws.write('..\\..\\evil.txt', 'x'), /escapes the workspace/);
      // A missing file is an error, not an empty string.
      await assert.rejects(() => ws.read('nope.txt'));
    } finally {
      await done();
    }
  });

  test(`${backend.name}: snapshot truncates instead of returning unbounded content`, async () => {
    const { ws, done } = await backend.make();
    try {
      await ws.write('big.txt', 'x'.repeat(9000));
      const [file] = await ws.snapshot(100);
      assert.ok(file.content.length < 200, `got ${file.content.length} chars`);
      assert.match(file.content, /truncated/);
    } finally {
      await done();
    }
  });
}

test('NodeWorkspace snapshot walks into subdirectories', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'wf-walk-'));
  try {
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'sub', 'inner.txt'), 'deep', 'utf8');
    await writeFile(join(dir, 'top.txt'), 'shallow', 'utf8');
    const snap = await new NodeWorkspace(dir).snapshot();
    assert.deepEqual(snap.map((f) => f.path).sort(), ['sub/inner.txt', 'top.txt']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
