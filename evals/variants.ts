// A "variant" is one configuration of the orchestrator.
//
// The point of the whole harness is that you cannot argue your way to knowing
// whether the verifier is worth its latency, or whether replanning actually
// recovers anything. You turn the knob, run the same tasks, and read the
// number. Every baseline below exists to isolate exactly one claim the README
// makes.

import { SUITE, type Expect, type Task } from './suite.ts';

export type ProviderName = 'mock' | 'openrouter';
export type VerifierMode = 'full' | 'structural' | 'off';

export interface Variant {
  id: string;
  name: string;
  tagline: string;
  /** Set on the six shipped baselines; absent on anything a visitor builds. */
  builtin?: boolean;
  /** What this configuration is supposed to demonstrate. */
  claim?: string;

  provider: ProviderName;
  model?: string;

  /** Which builtin tools are registered. The planner sees exactly this list. */
  tools: string[];

  maxReplans: number;
  maxSteps: number;
  maxStepRetries: number;
  maxPlanRepairs: number;
  stepTimeoutMs: number;
  concurrency: number;
  verifySteps: boolean;
  verifierMode: VerifierMode;
  /**
   * Empty string means "use the stage's built-in prompt".
   *
   * These three are where a wrapper's own behaviour actually lives. Swapping
   * them and rerunning the suite is the cheapest experiment the harness offers:
   * change the instructions, read the delta, keep or discard.
   */
  plannerSystemPrompt: string;
  verifierSystemPrompt: string;
  replannerSystemPrompt: string;

  /** Task ids from the shipped suite. */
  tasks: string[];

  /**
   * Tasks written by whoever is using the harness.
   *
   * Without these the harness only answers "how does your configuration do on
   * MY five tasks", which is the less interesting question. These let someone
   * bring the workflow they actually care about.
   */
  customTasks: CustomTask[];

  /** Extra files seeded into the workspace, so custom tasks have something to read. */
  fixtures: { path: string; content: string }[];
}

export interface CustomTask {
  id: string;
  goal: string;
  expect: Expect;
  sideEffect?: { file: string; matches: string };
}

export const ALL_TOOLS = [
  'calculator',
  'aggregate',
  'json_extract',
  'string_transform',
  'http_get',
  'read_file',
  'list_files',
  'write_file',
  'llm_generate',
] as const;

export const ALL_TASK_IDS = SUITE.tasks.map((t) => t.id);

export const DEFAULT_VARIANT: Variant = {
  id: 'reference',
  name: 'Reference',
  tagline: 'Every stage on. The configuration the README describes.',
  provider: 'mock',
  tools: [...ALL_TOOLS],
  maxReplans: 2,
  maxSteps: 12,
  maxStepRetries: 2,
  maxPlanRepairs: 2,
  stepTimeoutMs: 30_000,
  concurrency: 4,
  verifySteps: true,
  verifierMode: 'full',
  plannerSystemPrompt: '',
  verifierSystemPrompt: '',
  replannerSystemPrompt: '',
  tasks: [...ALL_TASK_IDS],
  customTasks: [],
  fixtures: [],
};

const from = (over: Partial<Variant> & Pick<Variant, 'id' | 'name' | 'tagline' | 'claim'>): Variant =>
  ({ ...DEFAULT_VARIANT, ...over, builtin: true });

// Each baseline changes ONE thing. Read down the leaderboard and the deltas
// are the argument.
export const BASELINES: Variant[] = [
  from({
    id: 'reference',
    name: 'Reference',
    tagline: 'Every stage on. The configuration the README describes.',
    claim: 'The control. Plan is validated, every step is verified, failures get up to 2 repair cycles.',
  }),

  from({
    id: 'no-verifier',
    name: 'No verifier',
    tagline: 'Steps run, nothing checks whether the answer is right.',
    claim:
      'The interesting failure: a step that succeeds and is still wrong. Nothing throws, so the run reports success and hands back garbage. Compare its answer on replan-recovery against the reference.',
    verifySteps: false,
    verifierMode: 'off',
  }),

  from({
    id: 'structural-only',
    name: 'Structural checks only',
    tagline: 'Cheap checks kept, the LLM judge removed.',
    claim:
      'The uncomfortable result. On this suite it also scores 5/5, at roughly a third of the LLM calls -- the goal text says "average of the numbers", the wrong answer contains no digits, and the free type check catches it before the judge is ever asked. The judge earns nothing here. That is a finding, not a bug, and it is the reason to run a harness instead of arguing.',
    verifierMode: 'structural',
  }),

  from({
    id: 'no-replan',
    name: 'No repair budget',
    tagline: 'Verification on, but a rejected plan is never fixed.',
    claim:
      'Isolates replanning from verification. This one still detects the bad plan -- it just cannot do anything about it, so it fails loudly instead of silently. That is the difference between this and "No verifier".',
    maxReplans: 0,
  }),

  from({
    id: 'single-step',
    name: 'Single step',
    tagline: 'Plans capped at one step. No decomposition allowed.',
    claim:
      'A control for whether decomposition is doing any work. Anything needing a chain gets rejected by the validator before it runs.',
    maxSteps: 1,
  }),

  from({
    id: 'serial',
    name: 'Serial execution',
    tagline: 'Identical to Reference, but one step at a time.',
    claim:
      'Correctness is unchanged, which is the half of the claim that matters. The wall-time half does not show up under the mock provider, where a tool call costs microseconds and there is nothing to overlap. Run it against openrouter, where a step costs a network round trip, to see the difference the DAG is actually for.',
    concurrency: 1,
  }),
];

/* ------------------------------------------------------------------ */

// Everything here arrives from a public HTTP endpoint, so nothing is trusted.
// Unknown tools and task ids are dropped rather than rejected, numbers are
// clamped to ranges that cannot exhaust a serverless function, and the planner
// prompt is length-capped.
export function normalizeVariant(raw: unknown): Variant {
  const o = (raw ?? {}) as Record<string, unknown>;
  const int = (v: unknown, lo: number, hi: number, dflt: number): number => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  const str = (v: unknown, max: number, dflt: string): string =>
    typeof v === 'string' ? v.slice(0, max) : dflt;

  const tools = Array.isArray(o.tools)
    ? (ALL_TOOLS as readonly string[]).filter((t) => (o.tools as unknown[]).includes(t))
    : [...ALL_TOOLS];

  const tasks = Array.isArray(o.tasks)
    ? ALL_TASK_IDS.filter((t) => (o.tasks as unknown[]).includes(t))
    : [...ALL_TASK_IDS];

  const customTasks = normalizeCustomTasks(o.customTasks);
  const fixtures = normalizeFixtures(o.fixtures);

  const mode = o.verifierMode;
  const verifierMode: VerifierMode =
    mode === 'off' || mode === 'structural' || mode === 'full' ? mode : 'full';

  return {
    id: str(o.id, 64, 'custom').replace(/[^\w-]/g, '-') || 'custom',
    name: str(o.name, 60, 'Untitled variant').trim() || 'Untitled variant',
    tagline: str(o.tagline, 160, ''),
    builtin: false,
    provider: o.provider === 'openrouter' ? 'openrouter' : 'mock',
    model: str(o.model, 80, '') || undefined,
    // A registry with no tools cannot produce any valid plan, which makes for a
    // confusing run rather than an informative one.
    tools: tools.length ? tools : [...ALL_TOOLS],
    maxReplans: int(o.maxReplans, 0, 5, 2),
    maxSteps: int(o.maxSteps, 1, 24, 12),
    maxStepRetries: int(o.maxStepRetries, 0, 4, 2),
    maxPlanRepairs: int(o.maxPlanRepairs, 0, 4, 2),
    stepTimeoutMs: int(o.stepTimeoutMs, 500, 30_000, 30_000),
    concurrency: int(o.concurrency, 1, 8, 4),
    verifySteps: o.verifySteps !== false,
    verifierMode,
    plannerSystemPrompt: str(o.plannerSystemPrompt, 8000, ''),
    verifierSystemPrompt: str(o.verifierSystemPrompt, 8000, ''),
    replannerSystemPrompt: str(o.replannerSystemPrompt, 8000, ''),
    // A configuration with no shipped tasks is fine as long as it brought its
    // own, so the fallback only applies when there is nothing to run at all.
    tasks: tasks.length || customTasks.length ? tasks : [...ALL_TASK_IDS],
    customTasks,
    fixtures,
  };
}

const MAX_CUSTOM_TASKS = 12;
const MAX_FIXTURES = 12;
const MAX_FIXTURE_BYTES = 20_000;

function normalizeCustomTasks(raw: unknown): CustomTask[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CustomTask[] = [];

  for (const item of raw.slice(0, MAX_CUSTOM_TASKS)) {
    const o = (item ?? {}) as Record<string, unknown>;
    const goal = typeof o.goal === 'string' ? o.goal.trim().slice(0, 400) : '';
    if (!goal) continue;

    let id = (typeof o.id === 'string' && o.id.trim() ? o.id : goal)
      .toLowerCase().slice(0, 48)
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!id) id = `custom-${out.length + 1}`;
    // Colliding with a shipped id would make the suite ambiguous about which
    // task a result belongs to.
    while (seen.has(id) || ALL_TASK_IDS.includes(id)) id = `${id}-2`;
    seen.add(id);

    out.push({ id, goal, expect: normalizeExpect(o.expect), sideEffect: normalizeSideEffect(o.sideEffect) });
  }
  return out;
}

function normalizeExpect(raw: unknown): Expect {
  const o = (raw ?? {}) as Record<string, unknown>;
  const kind = o.kind;
  if (kind === 'number') {
    const value = Number(o.value);
    return {
      kind: 'number',
      value: Number.isFinite(value) ? value : 0,
      tolerance: Number.isFinite(Number(o.tolerance)) ? Math.abs(Number(o.tolerance)) : 0.001,
    };
  }
  if (kind === 'equals') return { kind: 'equals', value: String(o.value ?? '').slice(0, 400) };
  if (kind === 'matches') return { kind: 'matches', value: safePattern(o.value) };
  // Anything unrecognised becomes the weakest useful check rather than an error.
  return { kind: 'nonEmpty' };
}

function normalizeSideEffect(raw: unknown): { file: string; matches: string } | undefined {
  const o = (raw ?? {}) as Record<string, unknown>;
  const file = typeof o.file === 'string' ? o.file.trim().slice(0, 120) : '';
  if (!file) return undefined;
  return { file, matches: safePattern(o.matches) };
}

// The pattern is compiled against output the run produced, so a broken one must
// degrade to "matches nothing" rather than throwing mid-grade. Length is capped
// because a pathological pattern is the one way a task can hang the tab.
function safePattern(raw: unknown): string {
  const src = typeof raw === 'string' ? raw.slice(0, 200) : '';
  if (!src) return '(?!)';
  try {
    new RegExp(src);
    return src;
  } catch {
    return '(?!)';
  }
}

function normalizeFixtures(raw: unknown): { path: string; content: string }[] {
  if (!Array.isArray(raw)) return [];
  const out: { path: string; content: string }[] = [];
  for (const item of raw.slice(0, MAX_FIXTURES)) {
    const o = (item ?? {}) as Record<string, unknown>;
    const path = typeof o.path === 'string' ? o.path.trim().slice(0, 120) : '';
    if (!path) continue;
    // The Workspace rejects anything that escapes, but catching it here means a
    // bad fixture is dropped rather than failing every task that seeds it.
    if (path.startsWith('/') || path.includes('..') || /^[a-zA-Z]:/.test(path)) continue;
    out.push({ path, content: typeof o.content === 'string' ? o.content.slice(0, MAX_FIXTURE_BYTES) : '' });
  }
  return out;
}

/** Every task a variant will run: the shipped ones it selected, plus its own. */
export function tasksFor(variant: Variant): Task[] {
  const shipped = SUITE.tasks.filter((t) => variant.tasks.includes(t.id));
  const custom: Task[] = (variant.customTasks ?? []).map((c) => ({
    id: c.id,
    goal: c.goal,
    expect: c.expect,
    sideEffect: c.sideEffect,
    probes: ['custom task'],
  }));
  return [...shipped, ...custom];
}

/** The files a run starts from: the suite fixtures, plus anything the variant added. */
export function fixturesFor(variant: Variant): Record<string, string> {
  const files: Record<string, string> = { ...SUITE.fixtures.files };
  for (const f of variant.fixtures ?? []) files[f.path] = f.content;
  return files;
}
