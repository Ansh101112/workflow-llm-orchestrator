/**
 * Core contracts for the orchestrator.
 *
 * The design rule everywhere below: the LLM proposes, the runtime disposes.
 * A model emits a *plan* (data), never an action. Every plan crosses a
 * validation boundary before anything executes, and every execution result
 * crosses a verification boundary before it is believed.
 */

/** A tool the planner is allowed to reference. */
export interface ToolSpec {
  name: string;
  description: string;
  /** JSON-Schema-ish shape, embedded verbatim into the planner prompt. */
  parameters: Record<string, ParamSpec>;
  /** Marks tools with side effects: never retried blindly, never speculated on. */
  mutating?: boolean;
  /** Rough cost hint the planner is told about, so it prefers cheap tools. */
  costHint?: 'free' | 'cheap' | 'expensive';
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export interface ParamSpec {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  required?: boolean;
}

export interface ToolContext {
  llm: LLMProvider;
  signal?: AbortSignal;
  log: (msg: string, data?: unknown) => void;
}

/** One node of the plan DAG. */
export interface PlanStep {
  id: string;
  tool: string;
  /** Argument values. Strings may contain `{{stepId.path.to.value}}` refs. */
  args: Record<string, unknown>;
  /** Step ids this one consumes. Derived refs are merged in during validation. */
  dependsOn: string[];
  /** Why the planner chose this step. Surfaced in traces; not executed. */
  rationale?: string;
  /**
   * A natural-language postcondition. The verifier checks the step output
   * against this. Omit to accept any non-error output.
   */
  expects?: string;
}

export interface Plan {
  goal: string;
  steps: PlanStep[];
  /** Step id whose output is the answer. */
  finalStep: string;
}

export type StepStatus = 'pending' | 'running' | 'ok' | 'failed' | 'skipped';

export interface StepResult {
  stepId: string;
  tool: string;
  status: StepStatus;
  output?: unknown;
  error?: string;
  attempts: number;
  ms: number;
  verdict?: Verdict;
}

export interface Verdict {
  passed: boolean;
  reason: string;
  /** 0..1. Low confidence on a pass still triggers a re-check at goal level. */
  confidence: number;
}

export interface RunResult {
  goal: string;
  success: boolean;
  answer?: unknown;
  plan: Plan;
  steps: StepResult[];
  replans: number;
  verdict?: Verdict;
  usage: Usage;
  ms: number;
  events: TraceEvent[];
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
  calls: number;
}

export interface TraceEvent {
  t: number;
  phase: 'plan' | 'validate' | 'execute' | 'verify' | 'replan' | 'finish';
  level: 'info' | 'warn' | 'error';
  msg: string;
  data?: unknown;
}

/* ---------------------------------------------------------------- LLM layer */

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

export interface LLMProvider {
  readonly name: string;
  complete(messages: LLMMessage[], opts?: LLMOptions): Promise<LLMResponse>;
}

export interface LLMOptions {
  temperature?: number;
  maxTokens?: number;
  /** Hint that the response must be a single JSON object. */
  json?: boolean;
  signal?: AbortSignal;
}

/* ------------------------------------------------------------ orchestration */

export interface OrchestratorConfig {
  /** Hard ceiling on replan cycles. Prevents the classic infinite repair loop. */
  maxReplans?: number;
  /** Per-step retry budget for transient (non-semantic) failures. */
  maxStepRetries?: number;
  /** Max steps a single plan may contain. Rejects runaway plans at validation. */
  maxSteps?: number;
  /** Per-step wall-clock timeout in ms. */
  stepTimeoutMs?: number;
  /** Verify each step against its `expects`, not just the final answer. */
  verifySteps?: boolean;
  /** Run independent steps concurrently. */
  concurrency?: number;
  onEvent?: (e: TraceEvent) => void;
}
