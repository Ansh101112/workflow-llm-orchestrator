import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SUITE } from './suite.ts';
import { NodeWorkspace } from '../src/tools/nodeWorkspace.ts';
import { runTask, summarize, type TaskOutcome } from './harness.ts';
import { BASELINES, DEFAULT_VARIANT, type Variant } from './variants.ts';

/**
 * Eval harness, command line front end.
 *
 * The measuring lives in harness.ts. This file parses flags and prints a table.
 * The web API is a different front end onto the same function, so the number in
 * the browser and the number gating CI cannot drift apart.
 *
 * Two provider modes, measuring two different things:
 *
 *   --provider mock        deterministic. Measures the ENGINE: does plan
 *                          validation catch what it should, does the DAG
 *                          executor resolve dependencies correctly, does
 *                          verification catch a wrong-tool plan, does replan
 *                          recover, is the replan budget respected. Zero cost,
 *                          zero variance, runs in CI on every push.
 *
 *   --provider openrouter  measures the MODEL: plan validity on the first
 *                          attempt, step efficiency, replan rate, token cost.
 *                          Use --repeat N to get variance, because a single
 *                          agentic run is not a measurement.
 *
 * The distinction matters. Most agent benchmarks conflate the two and end up
 * reporting model variance as if it were system behaviour.
 *
 * Usage:
 *   node evals/run.ts
 *   node evals/run.ts --provider openrouter --repeat 5
 *   node evals/run.ts --variant no-verifier      # run a shipped baseline
 *   node evals/run.ts --list                     # show the baselines
 */

const HERE = dirname(fileURLToPath(import.meta.url));

function report(outcomes: TaskOutcome[], repeat: number): string {
  const s = summarize(outcomes);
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
  lines.push(`task success rate  : ${s.passed}/${s.tasks} (${(s.successRate * 100).toFixed(1)}%)${repeat > 1 ? `  over ${repeat} repeats` : ''}`);
  lines.push(`plan validity      : ${Math.round(s.planValidity * s.tasks)}/${s.tasks}`);
  lines.push(`mean steps/task    : ${s.meanSteps.toFixed(2)}`);
  lines.push(`replan rate        : ${s.replanRate.toFixed(2)} per task`);
  lines.push(`verifier rejections: ${s.verifierCaught} total`);
  lines.push(`llm calls / task   : ${s.llmCallsPerTask.toFixed(1)}`);
  lines.push(`tokens / task      : ${Math.round(s.promptTokensPerTask)} in, ${Math.round(s.completionTokensPerTask)} out`);
  lines.push(`wall time / task   : ${Math.round(s.msPerTask)}ms`);
  lines.push('');
  return lines.join('\n');
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (k: string, d: string) => {
    const i = argv.indexOf(`--${k}`);
    return i === -1 ? d : (argv[i + 1] ?? d);
  };

  if (argv.includes('--list')) {
    console.log('\nbaseline variants:\n');
    for (const b of BASELINES) console.log(`  ${b.id.padEnd(18)} ${b.tagline}`);
    console.log('');
    return;
  }

  const variantId = flag('variant', 'reference');
  const base = BASELINES.find((b) => b.id === variantId);
  if (!base) {
    console.error(`unknown variant "${variantId}". Try --list.`);
    process.exit(2);
  }

  const providerName = flag('provider', base.provider);
  const repeat = Number(flag('repeat', '1'));
  const failUnder = Number(flag('fail-under', '0'));
  const workspace = new NodeWorkspace(resolve(HERE, '..', 'workspace-eval'));

  const variant: Variant = {
    ...DEFAULT_VARIANT,
    ...base,
    provider: providerName === 'openrouter' ? 'openrouter' : 'mock',
    model: flag('model', '') || base.model,
  };

  const tasks = SUITE.tasks.filter((t) => variant.tasks.includes(t.id));
  console.log(`variant: ${variant.id}  provider: ${variant.provider}  tasks: ${tasks.length}  repeat: ${repeat}`);

  const outcomes: TaskOutcome[] = [];
  for (let r = 0; r < repeat; r++) {
    for (const task of tasks) {
      outcomes.push(await runTask(task, { variant, workspace }));
    }
  }

  console.log(report(outcomes, repeat));

  const outDir = resolve(HERE, 'results');
  await mkdir(outDir, { recursive: true });
  await writeFile(
    resolve(outDir, `${variant.id}_${variant.provider}`.replace(/[^\w]/g, '_') + '.json'),
    JSON.stringify({ variant, repeat, scorecard: summarize(outcomes), outcomes }, null, 2),
    'utf8',
  );

  await workspace.destroy();

  const rate = summarize(outcomes).successRate;
  if (rate < failUnder) {
    console.error(`FAIL: success rate ${rate.toFixed(3)} < threshold ${failUnder}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
