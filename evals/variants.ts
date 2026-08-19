// A "variant" is one configuration of the orchestrator.
//
// The point of the whole harness is that you cannot argue your way to knowing
// whether the verifier is worth its latency, or whether replanning actually
// recovers anything. You turn the knob, run the same tasks, and read the
// number. Every baseline below exists to isolate exactly one claim the README
// makes.

import { SUITE } from './suite.ts';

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
  /** Empty string means "use the built-in planner prompt". */
  plannerSystemPrompt: string;

  /** Task ids from the suite. */
  tasks: string[];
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
  tasks: [...ALL_TASK_IDS],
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
    tasks: tasks.length ? tasks : [...ALL_TASK_IDS],
  };
}
