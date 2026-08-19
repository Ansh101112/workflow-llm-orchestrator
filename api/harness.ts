// Run ONE eval task against ONE variant and return the whole run.
//
// One task per request, not the whole suite, for two reasons. It keeps every
// invocation far inside the function time limit even when the variant is
// pointed at a real model, and it lets the browser fill the results in as they
// land instead of staring at a spinner until the last task finishes.
//
// The response carries the full RunResult -- plan, every step, every trace
// event -- because a scorecard you cannot drill into is a number you have to
// take on faith.

import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { rm } from 'node:fs/promises';
import { SUITE } from '../evals/suite.ts';
import { runTask } from '../evals/harness.ts';
import { normalizeVariant } from '../evals/variants.ts';
import { fail, json, readJson, route } from '../lib/http.ts';

export default route('POST', async (req, res) => {
  const body = (await readJson(req)) as Record<string, unknown>;
  const variant = normalizeVariant(body.variant);

  const taskId = String(body.taskId ?? '');
  const task = SUITE.tasks.find((t) => t.id === taskId);
  if (!task) {
    fail(res, 400, `unknown task "${taskId}"; expected one of ${SUITE.tasks.map((t) => t.id).join(', ')}`);
    return;
  }

  // A visitor asking for a real model has to bring their own key. There is no
  // server-side key to fall back to, so this cannot be turned into a free proxy.
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
  if (variant.provider === 'openrouter' && !apiKey) {
    fail(res, 400, 'the openrouter provider needs an API key, supplied per request. Nothing is stored server-side.');
    return;
  }

  // Unique per invocation: a serverless container is reused across requests, so
  // a shared directory would let two concurrent runs read each other's files.
  const workspace = resolve(tmpdir(), `wf-${randomUUID()}`);
  try {
    const outcome = await runTask(task, { variant, workspace, apiKey, includeRun: true });
    json(res, 200, { variant: { ...variant, model: variant.model ?? null }, outcome });
  } finally {
    await rm(workspace, { recursive: true, force: true }).catch(() => {});
  }
});
