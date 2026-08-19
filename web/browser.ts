// The browser entry point.
//
// Everything the page needs, bundled into one ES module. There is no backend:
// the planner, the plan validator, the DAG executor, the verifier, the
// replanner and the eval harness all run in the tab, against an in-memory
// workspace.
//
// That is not a scaled-down copy for demo purposes. It is the same
// evals/harness.ts that CI gates on and the CLI prints tables from -- the only
// thing that differs is which Workspace implementation gets passed in, which is
// the whole reason that abstraction exists.

import { MemoryWorkspace } from '../src/tools/workspace.ts';
import { PLANNER_SYSTEM_PROMPT } from '../src/planner/planner.ts';
import { VERIFIER_SYSTEM_PROMPT } from '../src/verifier/verifier.ts';
import { REPLANNER_SYSTEM_PROMPT } from '../src/replanner/replanner.ts';
import { SUITE } from '../evals/suite.ts';
import {
  BASELINES, DEFAULT_VARIANT, ALL_TOOLS, normalizeVariant, tasksFor, fixturesFor,
  type Variant,
} from '../evals/variants.ts';
import {
  runTask, makeRegistry, orchestratorFor, render, summarize,
  type TaskOutcome, type Scorecard,
} from '../evals/harness.ts';
import type { RunResult } from '../src/types.ts';
import type { WorkspaceFile } from '../src/tools/workspace.ts';

export { normalizeVariant, summarize, SUITE, BASELINES, DEFAULT_VARIANT };
export type { Variant, TaskOutcome, Scorecard };

const MAX_GOAL_CHARS = 400;

/**
 * Everything needed to render the builder.
 *
 * Read off the live registry rather than written out again by hand, so the tool
 * blurbs on the page are the exact text the planner is shown.
 */
export function meta() {
  const registry = makeRegistry(
    { ...DEFAULT_VARIANT, tools: [...ALL_TOOLS] },
    new MemoryWorkspace(),
  );

  return {
    tools: registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      mutating: Boolean(t.mutating),
      costHint: t.costHint ?? 'free',
      parameters: Object.entries(t.parameters).map(([name, p]) => ({
        name, type: p.type, required: p.required !== false, description: p.description,
      })),
    })),

    tasks: SUITE.tasks.map((t) => ({
      id: t.id,
      goal: t.goal,
      probes: t.probes,
      expect: t.expect,
      sideEffect: t.sideEffect ?? null,
      expectReplans: t.expectReplans ?? null,
    })),

    fixtures: {
      files: Object.entries(SUITE.fixtures.files).map(([path, content]) => ({ path, content })),
      http: Object.keys(SUITE.fixtures.http),
    },

    baselines: BASELINES,
    defaults: DEFAULT_VARIANT,
    prompts: {
      planner: PLANNER_SYSTEM_PROMPT,
      verifier: VERIFIER_SYSTEM_PROMPT,
      replanner: REPLANNER_SYSTEM_PROMPT,
    },
  };
}

/** Every task a configuration will run, shipped plus its own. Used by the UI. */
export function tasksOf(rawVariant: unknown) {
  return tasksFor(normalizeVariant(rawVariant));
}

/** Run one eval task against one configuration, with the full run attached. */
export async function runHarnessTask(
  rawVariant: unknown,
  taskId: string,
  apiKey?: string,
): Promise<TaskOutcome> {
  const variant = normalizeVariant(rawVariant);
  // Looked up across the variant's own tasks too, not just the shipped suite.
  const task = tasksFor(variant).find((t) => t.id === taskId);
  if (!task) throw new Error(`unknown task "${taskId}"`);
  requireKey(variant, apiKey);

  // A fresh workspace per task. Nothing survives between runs, which is the
  // same guarantee the CLI gets from deleting and re-seeding a directory.
  return await runTask(task, {
    variant,
    workspace: new MemoryWorkspace(),
    apiKey,
    includeRun: true,
  });
}

export interface GoalRun {
  run: RunResult;
  answer: string;
  workspace: WorkspaceFile[];
}

/** Run an arbitrary goal. No grading -- there is no expected answer for this. */
export async function runGoal(rawVariant: unknown, goal: string, apiKey?: string): Promise<GoalRun> {
  const variant = normalizeVariant(rawVariant);
  const trimmed = String(goal ?? '').trim();
  if (!trimmed) throw new Error('goal is required');
  if (trimmed.length > MAX_GOAL_CHARS) {
    throw new Error(`goal is ${trimmed.length} characters; the limit is ${MAX_GOAL_CHARS}`);
  }
  requireKey(variant, apiKey);

  const workspace = new MemoryWorkspace();
  await workspace.reset(fixturesFor(variant));
  const run = await orchestratorFor(variant, workspace, apiKey).run(trimmed);

  return { run, answer: render(run.answer), workspace: await workspace.snapshot() };
}

function requireKey(variant: Variant, apiKey?: string): void {
  if (variant.provider === 'openrouter' && !apiKey?.trim()) {
    throw new Error('the openrouter provider needs your own API key');
  }
}
