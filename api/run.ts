// Run one arbitrary goal against one variant.
//
// Same engine as the eval endpoint, minus the grading -- there is no expected
// answer for a goal somebody just typed. What comes back is the plan, the
// steps, the verdicts and the trace, which is the part worth looking at.
//
// Under the mock provider this only handles the goal shapes the fixture knows
// how to plan for; the frontend says so. Point it at a real model and it plans
// whatever you ask.

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { rm, readdir, readFile } from 'node:fs/promises';
import { Orchestrator } from '../src/index.ts';
import { makeProvider, makeRegistry, seedWorkspace, render } from '../evals/harness.ts';
import { normalizeVariant } from '../evals/variants.ts';
import { fail, json, readJson, route } from '../lib/http.ts';

const MAX_GOAL_CHARS = 400;

export default route('POST', async (req, res) => {
  const body = (await readJson(req)) as Record<string, unknown>;
  const variant = normalizeVariant(body.variant);

  const goal = String(body.goal ?? '').trim();
  if (!goal) {
    fail(res, 400, 'goal is required');
    return;
  }
  if (goal.length > MAX_GOAL_CHARS) {
    fail(res, 400, `goal is ${goal.length} characters; the limit is ${MAX_GOAL_CHARS}`);
    return;
  }

  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (variant.provider === 'openrouter' && !apiKey) {
    fail(res, 400, 'the openrouter provider needs an API key, supplied per request. Nothing is stored server-side.');
    return;
  }

  const workspace = resolve(tmpdir(), `wf-${randomUUID()}`);
  try {
    await seedWorkspace(workspace);
    const orch = new Orchestrator(makeRegistry(variant, workspace), makeProvider(variant, apiKey), {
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

    const run = await orch.run(goal);

    // Show what the run left on disk. A workflow whose last step writes a file
    // should be judged on the file, not on the string the tool returned.
    const files: { path: string; content: string }[] = [];
    for (const name of (await readdir(workspace).catch(() => [])).sort()) {
      const content = await readFile(resolve(workspace, name), 'utf8').catch(() => null);
      if (content !== null) files.push({ path: name, content: content.slice(0, 4000) });
    }

    json(res, 200, {
      variant: { ...variant, model: variant.model ?? null },
      run,
      answer: render(run.answer),
      workspace: files,
    });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
});
