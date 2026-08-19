// All the shared types live here so every other file imports from one place.
//
// Main idea to keep in mind while reading the rest of the code:
// the LLM only ever returns DATA (a plan). It never runs anything itself.
// The runtime is what decides if that data is valid and what actually executes.

// A tool the planner is allowed to use
export interface ToolSpec {
  name: string;
  description: string;
  // Parameter shapes. This gets printed into the planner prompt as-is.
  parameters: Record<string, ParamSpec>;
  // true = this tool changes something (writes a file, calls an API).
  // We never retry these automatically.
  mutating?: boolean;
  // Told to the planner so it picks cheap tools when it can
  costHint?: 'free' | 'cheap' | 'expensive';
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;
}

export interface ParamSpec {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  required?: boolean;
}

// Passed to every tool when it runs
export interface ToolContext {
  llm: LLMProvider;
  signal?: AbortSignal;
  log: (msg: string, data?: unknown) => void;
}

// One node in the plan
export interface PlanStep {
  id: string;
  tool: string;
  // Values for the tool. Strings can contain {{stepId}} to pull in an
  // earlier step's output.
  args: Record<string, unknown>;
  // Which steps must finish first. We also auto-detect these from {{refs}}.
  dependsOn: string[];
  // Why the planner picked this step. Only shown in logs, never executed.
  rationale?: string;
  // What a correct output looks like, in plain English.
  // The verifier checks the real output against this.
  expects?: string;
}

export interface Plan {
  goal: string;
  steps: PlanStep[];
  // Which step's output is the final answer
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

// The verifier's answer about one output
export interface Verdict {
  passed: boolean;
  reason: string;
  // 0 to 1. We keep this instead of just true/false because a "pass" the
  // verifier isn't sure about should still get a second look later.
  confidence: number;
}

// Everything about one full run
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

// One line in the run log
export interface TraceEvent {
  t: number;
  phase: 'plan' | 'validate' | 'execute' | 'verify' | 'replan' | 'finish';
  level: 'info' | 'warn' | 'error';
  msg: string;
  data?: unknown;
}

// ---------- LLM side ----------

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMResponse {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

// Implement these two things and you can plug in any model.
// See llm/mock.ts and llm/openrouter.ts.
export interface LLMProvider {
  readonly name: string;
  complete(messages: LLMMessage[], opts?: LLMOptions): Promise<LLMResponse>;
}

export interface LLMOptions {
  temperature?: number;
  maxTokens?: number;
  // Tells the provider we want a single JSON object back
  json?: boolean;
  signal?: AbortSignal;
}

// ---------- orchestrator settings ----------

export interface OrchestratorConfig {
  // Max repair cycles. Stops the "keep replanning forever" loop.
  maxReplans?: number;
  // Retries per step, only for temporary failures like timeouts
  maxStepRetries?: number;
  // Max steps allowed in one plan. Rejects runaway plans early.
  maxSteps?: number;
  // Timeout per step, in ms
  stepTimeoutMs?: number;
  // Check every step against its `expects`, not just the final answer
  verifySteps?: boolean;
  // How hard the verifier looks. 'full' (default) runs the LLM judge,
  // 'structural' stops at the cheap checks, 'off' passes everything.
  verifierMode?: 'full' | 'structural' | 'off';
  // How many times the planner may be handed its validation errors and asked
  // to fix them before we give up.
  maxPlanRepairs?: number;
  // Replace the instructions given to each stage. Unset uses the built-in
  // prompt. These are the three places a wrapper's own behaviour lives, so all
  // three are swappable rather than just the first one.
  plannerSystemPrompt?: string;
  verifierSystemPrompt?: string;
  replannerSystemPrompt?: string;
  // How many independent steps can run at once
  concurrency?: number;
  onEvent?: (e: TraceEvent) => void;
}
