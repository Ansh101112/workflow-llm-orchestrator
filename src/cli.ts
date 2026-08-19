#!/usr/bin/env node
import { resolve } from 'node:path';
import { Orchestrator } from './index.ts';
import { ToolRegistry } from './registry/toolRegistry.ts';
import { builtinTools } from './tools/builtins.ts';
import { NodeWorkspace } from './tools/nodeWorkspace.ts';
import { MockProvider } from './llm/mock.ts';
import { OpenRouterProvider } from './llm/openrouter.ts';
import { formatRun, formatTrace } from './observability/trace.ts';
import type { LLMProvider } from './types.ts';

/**
 * Usage:
 *   node src/cli.ts "sum the numbers in data.csv and write the total to out.txt"
 *   node src/cli.ts --provider openrouter --trace "<goal>"
 */
async function main() {
  const argv = process.argv.slice(2);
  const flag = (name: string, fallback?: string) => {
    const i = argv.indexOf(`--${name}`);
    return i === -1 ? fallback : argv[i + 1];
  };
  const has = (name: string) => argv.includes(`--${name}`);

  const goal = argv.filter((a, i) =>
    !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && !isBoolFlag(argv[i - 1]))
  ).join(' ').trim();

  if (!goal) {
    console.error('usage: node src/cli.ts [--provider mock|openrouter] [--trace] [--workspace DIR] "<goal>"');
    process.exit(2);
  }

  const workspace = new NodeWorkspace(resolve(flag('workspace', 'workspace')!));
  // Seed a sample file so the demo goals have something to read. Written rather
  // than reset -- this is a directory the user chose, not a scratch one.
  await workspace.write('data.csv', 'item,qty\nwidget,12\ngadget,7\nsprocket,23\nflange,4\n');

  const provider: LLMProvider =
    flag('provider', 'mock') === 'openrouter' ? new OpenRouterProvider() : new MockProvider();

  const registry = new ToolRegistry().registerAll(
    builtinTools({
      workspace,
      allowNetwork: has('network'),
      httpFixtures: {
        'https://example.com/user.json':
          JSON.stringify({ name: 'Ada Lovelace', role: 'engineer', id: 1815 }),
      },
    }),
  );

  const orch = new Orchestrator(registry, provider, {
    maxReplans: Number(flag('max-replans', '2')),
    verifySteps: !has('no-verify'),
    concurrency: Number(flag('concurrency', '4')),
  });

  const run = await orch.run(goal);

  if (has('trace')) {
    console.log(formatTrace(run.events));
    console.log('');
  }
  if (has('json')) {
    console.log(JSON.stringify(run, null, 2));
  } else {
    console.log(formatRun(run));
  }
  process.exit(run.success ? 0 : 1);
}

function isBoolFlag(f: string): boolean {
  return ['--trace', '--json', '--network', '--no-verify'].includes(f);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
