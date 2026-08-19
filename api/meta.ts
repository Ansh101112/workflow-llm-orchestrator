// Everything the browser needs to render the builder, in one request.
//
// The alternative was hardcoding the tool list, the task list and the six
// baselines into the frontend. That would have been two definitions of the same
// thing, and the copy in the browser would have been the one that went stale.

import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { SUITE } from '../evals/suite.ts';
import { BASELINES, DEFAULT_VARIANT, ALL_TOOLS } from '../evals/variants.ts';
import { makeRegistry } from '../evals/harness.ts';
import { PLANNER_SYSTEM_PROMPT } from '../src/index.ts';
import { json, route } from '../lib/http.ts';

export default route('GET', async (_req, res) => {
  // Descriptions come from the registry rather than a second hand-written list,
  // so the tool blurbs in the UI are the exact text the planner is shown.
  const registry = makeRegistry(
    { ...DEFAULT_VARIANT, tools: [...ALL_TOOLS] },
    resolve(tmpdir(), 'wf-meta'),
  );

  json(res, 200, {
    tools: registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      mutating: Boolean(t.mutating),
      costHint: t.costHint ?? 'free',
      parameters: Object.entries(t.parameters).map(([name, p]) => ({
        name,
        type: p.type,
        required: p.required !== false,
        description: p.description,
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
    plannerPrompt: PLANNER_SYSTEM_PROMPT,
  });
});
