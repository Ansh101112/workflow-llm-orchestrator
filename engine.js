// src/tools/workspace.ts
function safePath(p) {
  const rel = normalize(p);
  if (!rel) throw new Error(`path must name a file: ${String(p)}`);
  return rel;
}
function safeDir(p) {
  if (p === void 0 || p === null || p === "" || p === ".") return "";
  return normalize(p);
}
function normalize(p) {
  if (typeof p !== "string" || !p.trim()) {
    throw new Error("path must be a non-empty string");
  }
  const raw = p.replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[a-zA-Z]:\//.test(raw)) {
    throw new Error(`absolute paths are not allowed: ${p}`);
  }
  const parts = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) throw new Error(`path escapes the workspace sandbox: ${p}`);
      parts.pop();
      continue;
    }
    parts.push(seg);
  }
  return parts.join("/");
}
var DEFAULT_MAX_BYTES = 4e3;
var MemoryWorkspace = class {
  files = /* @__PURE__ */ new Map();
  constructor(seed = {}) {
    for (const [path, content] of Object.entries(seed)) this.files.set(safePath(path), content);
  }
  async read(path) {
    const key = safePath(path);
    const content = this.files.get(key);
    if (content === void 0) throw new Error(`no such file: ${key}`);
    return content;
  }
  async write(path, content) {
    this.files.set(safePath(path), content);
  }
  async list(dir) {
    const base = safeDir(dir);
    const prefix = base ? `${base}/` : "";
    const names = /* @__PURE__ */ new Set();
    for (const key of this.files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      if (!rest) continue;
      names.add(rest.split("/")[0]);
    }
    return [...names].sort();
  }
  async reset(seed = {}) {
    this.files.clear();
    for (const [path, content] of Object.entries(seed)) this.files.set(safePath(path), content);
  }
  async snapshot(maxBytes = DEFAULT_MAX_BYTES) {
    return [...this.files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, content]) => ({ path, content: truncate(content, maxBytes) }));
  }
};
function truncate(content, maxBytes) {
  return content.length > maxBytes ? `${content.slice(0, maxBytes)}
...[truncated]` : content;
}

// src/llm/provider.ts
var InstrumentedProvider = class {
  name;
  promptTokens = 0;
  completionTokens = 0;
  calls = 0;
  inner;
  maxRetries;
  constructor(inner, maxRetries = 2) {
    this.inner = inner;
    this.maxRetries = maxRetries;
    this.name = inner.name;
  }
  async complete(messages, opts) {
    let lastErr;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const res = await this.inner.complete(messages, opts);
        this.calls++;
        this.promptTokens += res.promptTokens;
        this.completionTokens += res.completionTokens;
        return res;
      } catch (err) {
        lastErr = err;
        if (attempt === this.maxRetries) break;
        await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
      }
    }
    throw lastErr;
  }
  usage() {
    return {
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      calls: this.calls
    };
  }
};
function extractJSON(text) {
  const start = text.indexOf("{");
  if (start === -1) throw new SyntaxError("no JSON object found in response");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new SyntaxError("unbalanced JSON object in response");
}

// src/planner/schema.ts
var REF_PATTERN = /\{\{\s*([A-Za-z0-9_]+)((?:\.[\w[\]]+)*)\s*\}\}/g;
function validatePlan(raw, registry, maxSteps) {
  const errors = [];
  const obj = raw;
  if (typeof obj !== "object" || obj === null) {
    return { ok: false, errors: ["plan must be a JSON object"] };
  }
  if (typeof obj.goal !== "string" || !obj.goal.trim()) {
    errors.push("plan.goal must be a non-empty string");
  }
  if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
    return { ok: false, errors: [...errors, "plan.steps must be a non-empty array"] };
  }
  if (obj.steps.length > maxSteps) {
    errors.push(`plan has ${obj.steps.length} steps; the limit is ${maxSteps}`);
  }
  const steps = [];
  const seen = /* @__PURE__ */ new Set();
  obj.steps.forEach((s, i) => {
    const step = s;
    const where = `steps[${i}]`;
    if (typeof step?.id !== "string" || !step.id.trim()) {
      errors.push(`${where}.id must be a non-empty string`);
      return;
    }
    if (seen.has(step.id)) {
      errors.push(`${where}: duplicate step id "${step.id}"`);
      return;
    }
    seen.add(step.id);
    if (typeof step.tool !== "string") {
      errors.push(`${where}.tool must be a string`);
      return;
    }
    if (!registry.get(step.tool)) {
      errors.push(
        `${where}: unknown tool "${step.tool}". Use only: ${registry.names().join(", ")}`
      );
      return;
    }
    const args = step.args ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      errors.push(`${where}.args must be an object`);
      return;
    }
    errors.push(...registry.validateArgs(step.tool, args).map((e) => `${where}: ${e}`));
    const declared = Array.isArray(step.dependsOn) ? step.dependsOn : [];
    const derived = referencedSteps(args);
    const dependsOn = [.../* @__PURE__ */ new Set([...declared.filter((d) => typeof d === "string"), ...derived])];
    steps.push({
      id: step.id,
      tool: step.tool,
      args,
      dependsOn,
      rationale: typeof step.rationale === "string" ? step.rationale : void 0,
      expects: typeof step.expects === "string" ? step.expects : void 0
    });
  });
  const ids = new Set(steps.map((s) => s.id));
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      if (!ids.has(dep)) {
        errors.push(
          `step "${step.id}" depends on "${dep}", which is not a step id. Valid ids: ${[...ids].join(", ")}`
        );
      }
    }
  }
  const finalStep = typeof obj.finalStep === "string" ? obj.finalStep : steps[steps.length - 1]?.id;
  if (!finalStep || !ids.has(finalStep)) {
    errors.push(`plan.finalStep "${finalStep}" is not one of the step ids`);
  }
  const cycle = findCycle(steps);
  if (cycle) {
    errors.push(`dependency cycle: ${cycle.join(" -> ")}. The plan must be a DAG.`);
  }
  const unreachable = steps.map((s) => s.id).filter((id) => id !== finalStep && !contributesTo(id, finalStep, steps));
  if (unreachable.length) {
    errors.push(
      `WARN steps [${unreachable.join(", ")}] do not feed into finalStep "${finalStep}"`
    );
  }
  const fatal = errors.filter((e) => !e.startsWith("WARN"));
  return {
    ok: fatal.length === 0,
    errors,
    plan: fatal.length === 0 ? { goal: String(obj.goal ?? ""), steps, finalStep } : void 0
  };
}
function referencedSteps(args) {
  const found = /* @__PURE__ */ new Set();
  const walk = (v) => {
    if (typeof v === "string") {
      for (const m of v.matchAll(REF_PATTERN)) found.add(m[1]);
    } else if (Array.isArray(v)) {
      v.forEach(walk);
    } else if (v && typeof v === "object") {
      Object.values(v).forEach(walk);
    }
  };
  walk(args);
  return [...found];
}
function findCycle(steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const state = /* @__PURE__ */ new Map();
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 2) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const cyc = visit(dep);
      if (cyc) return cyc;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const s of steps) {
    const cyc = visit(s.id);
    if (cyc) return cyc;
  }
  return null;
}
function contributesTo(id, target, steps) {
  const byId = new Map(steps.map((s) => [s.id, s]));
  const seen = /* @__PURE__ */ new Set();
  const walk = (cur) => {
    if (cur === id) return true;
    if (seen.has(cur)) return false;
    seen.add(cur);
    return (byId.get(cur)?.dependsOn ?? []).some(walk);
  };
  return walk(target);
}

// src/planner/planner.ts
var SYSTEM = `<<PLANNER>>
You are a workflow planner. You do not execute anything. You emit a plan.

Return ONE JSON object, no prose, no markdown fence:

{
  "goal": "<restate the goal>",
  "steps": [
    {
      "id": "s1",
      "tool": "<tool name>",
      "args": { "<arg>": "<value>" },
      "dependsOn": [],
      "rationale": "<one line: why this step>",
      "expects": "<what a correct output looks like>"
    }
  ],
  "finalStep": "<id of the step whose output answers the goal>"
}

Rules:
- Use ONLY the listed tools. Never invent a tool or an argument name.
- To use an earlier step's output, write {{stepId}} inside a string argument.
  Reach into structured output with a path: {{s1.items[0].name}}.
- Steps form a DAG. Anything not connected by dependsOn may run in parallel, so
  do not create dependencies you do not need.
- Prefer the cheapest tool that can do the job. Tools marked EXPENSIVE call the
  model again; use them only for genuinely open-ended work.
- Tools marked MUTATING have side effects. Never use one speculatively.
- Keep the plan minimal. Every step must be necessary to reach the goal.
- "expects" is checked by a verifier. Make it concrete and falsifiable.`;
var Planner = class {
  llm;
  registry;
  opts;
  constructor(llm, registry, opts = {}) {
    this.llm = llm;
    this.registry = registry;
    this.opts = opts;
  }
  async plan(goal, log) {
    const maxRepairs = this.opts.maxRepairs ?? 2;
    const maxSteps = this.opts.maxSteps ?? 12;
    const messages = [
      { role: "system", content: this.opts.systemPrompt?.trim() || SYSTEM },
      {
        role: "user",
        content: `AVAILABLE TOOLS:
${this.registry.describe()}

GOAL: ${goal}`
      }
    ];
    let errors = [];
    for (let attempt = 1; attempt <= maxRepairs + 1; attempt++) {
      const res = await this.llm.complete(messages, { json: true, temperature: 0 });
      let parsed;
      try {
        parsed = extractJSON(res.text);
      } catch (err) {
        errors = [`response was not valid JSON: ${err.message}`];
        log?.("planner produced unparseable output", { attempt });
        messages.push(
          { role: "assistant", content: res.text },
          { role: "user", content: `That was not parseable JSON. ${errors[0]}
Return only the JSON object.` }
        );
        continue;
      }
      const result = validatePlan(parsed, this.registry, maxSteps);
      errors = result.errors;
      if (result.ok && result.plan) {
        const warnings = errors.filter((e) => e.startsWith("WARN"));
        if (warnings.length) log?.("plan validated with warnings", { warnings });
        return { plan: result.plan, errors: warnings, attempts: attempt };
      }
      log?.("plan rejected by validator", { attempt, errors });
      messages.push(
        { role: "assistant", content: res.text },
        {
          role: "user",
          content: `That plan is invalid:
${errors.map((e) => `- ${e}`).join("\n")}

Fix every issue and return the corrected JSON object only.`
        }
      );
    }
    return { errors, attempts: maxRepairs + 1 };
  }
};

// src/verifier/verifier.ts
var SYSTEM2 = `<<VERIFIER>>
You are a strict verifier. You are given an expectation and an actual output.
Decide whether the output satisfies the expectation.

Return ONE JSON object, no prose:
{"reason": "<one sentence of justification>", "passed": true|false, "confidence": 0.0-1.0}

Judge only what is in front of you. An output that is well-formed but answers a
different question FAILS. An output that restates the task instead of doing it
FAILS. Do not be charitable.`;
var Verifier = class _Verifier {
  llm;
  mode;
  system;
  constructor(llm, mode = "full", systemPrompt) {
    this.llm = llm;
    this.mode = mode;
    this.system = systemPrompt?.trim() || SYSTEM2;
  }
  // The cheap checks. Returns null if it can't tell either way,
  // which means "keep going, ask the model".
  static structural(output, expects) {
    if (output === void 0 || output === null || output === "") {
      return { passed: false, reason: "output is empty", confidence: 1 };
    }
    if (typeof output === "string") {
      const t = output.trim();
      if (!t) return { passed: false, reason: "output is whitespace only", confidence: 1 };
      if (/^(error|exception|traceback)\b/i.test(t)) {
        return { passed: false, reason: "output is an error message", confidence: 0.95 };
      }
      if (expects && /\b(number|numeric|count|sum|total|mean|average|price|amount)\b/i.test(expects) && !/-?\d/.test(t)) {
        return { passed: false, reason: "expectation is numeric but output contains no digits", confidence: 0.9 };
      }
    }
    return null;
  }
  async verifyStep(step, result) {
    if (result.status !== "ok") {
      return { passed: false, reason: result.error ?? "step did not complete", confidence: 1 };
    }
    if (this.mode === "off") {
      return { passed: true, reason: "verification disabled", confidence: 0 };
    }
    const structural = _Verifier.structural(result.output, step.expects);
    if (structural) return structural;
    if (!step.expects) {
      return { passed: true, reason: "no expectation declared; output is non-empty", confidence: 0.5 };
    }
    if (this.mode === "structural") {
      return { passed: true, reason: "structural checks only; no judge was run", confidence: 0.3 };
    }
    return await this.judge(step.expects, result.output, `tool ${step.tool}`);
  }
  async verifyGoal(goal, answer) {
    if (this.mode === "off") {
      return { passed: true, reason: "verification disabled", confidence: 0 };
    }
    const structural = _Verifier.structural(answer, goal);
    if (structural) return structural;
    if (this.mode === "structural") {
      return { passed: true, reason: "structural checks only; no judge was run", confidence: 0.3 };
    }
    return await this.judge(`A correct, complete answer to: ${goal}`, answer, "final answer");
  }
  async judge(expects, output, context) {
    const rendered = typeof output === "string" ? output : JSON.stringify(output, null, 2);
    const res = await this.llm.complete(
      [
        { role: "system", content: this.system },
        {
          role: "user",
          content: `CONTEXT: ${context}
EXPECTATION: ${expects}
OUTPUT:
${truncate2(rendered, 4e3)}`
        }
      ],
      { json: true, temperature: 0 }
    );
    try {
      const parsed = JSON.parse(res.text.slice(res.text.indexOf("{"), res.text.lastIndexOf("}") + 1));
      return {
        passed: Boolean(parsed.passed),
        reason: String(parsed.reason ?? "no reason given"),
        confidence: clamp(Number(parsed.confidence ?? 0.5))
      };
    } catch {
      return { passed: true, reason: "verifier response unparseable; not treated as failure", confidence: 0.2 };
    }
  }
};
function clamp(n) {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;
}
function truncate2(s, n) {
  return s.length <= n ? s : `${s.slice(0, n)}
...[truncated ${s.length - n} chars]`;
}

// src/replanner/replanner.ts
var SYSTEM3 = `<<REPLANNER>>
A workflow plan you produced did not work. You are given the goal, the plan, and
exactly what went wrong.

Return ONE corrected JSON plan, same schema as before, no prose.

Rules:
- Steps listed as ALREADY SUCCEEDED must keep their id, tool and args. Their
  outputs still exist and will not be recomputed. Reference them with {{id}}.
- Change what actually failed. If a tool was the wrong choice, choose a
  different tool -- do not re-issue the same call and hope.
- If the failure was a missing intermediate step, insert it.
- Do not restate the goal as an answer. Do not add unnecessary steps.`;
var Replanner = class {
  llm;
  registry;
  maxSteps;
  system;
  constructor(llm, registry, maxSteps = 12, systemPrompt) {
    this.llm = llm;
    this.registry = registry;
    this.maxSteps = maxSteps;
    this.system = systemPrompt?.trim() || SYSTEM3;
  }
  async replan(goal, plan, results, goalFailure) {
    const succeeded = plan.steps.filter((s) => results.get(s.id)?.status === "ok");
    const problems = plan.steps.map((s) => ({ step: s, r: results.get(s.id) })).filter(({ r }) => r && (r.status !== "ok" || r.verdict?.passed === false));
    const diagnosis = problems.length ? problems.map(({ step, r }) => r.status !== "ok" ? `step "${step.id}" (${step.tool}) ${r.status}: ${r.error}` : `step "${step.id}" (${step.tool}) ran but failed verification: ${r.verdict?.reason}`).join("; ") : goalFailure ?? "the final answer did not satisfy the goal";
    const content = [
      `AVAILABLE TOOLS:
${this.registry.describe()}`,
      `GOAL: ${goal}`,
      `PREVIOUS PLAN:
${JSON.stringify(plan, null, 2)}`,
      `ALREADY SUCCEEDED (keep these unchanged): ${succeeded.length ? succeeded.map((s) => s.id).join(", ") : "none"}`,
      `WHAT WENT WRONG: ${diagnosis}`,
      goalFailure ? `GOAL-LEVEL VERDICT: ${goalFailure}` : ""
    ].filter(Boolean).join("\n\n");
    const res = await this.llm.complete(
      [{ role: "system", content: this.system }, { role: "user", content }],
      { json: true, temperature: 0 }
    );
    let parsed;
    try {
      parsed = extractJSON(res.text);
    } catch (err) {
      return { errors: [`replanner output was not JSON: ${err.message}`], diagnosis };
    }
    const validated = validatePlan(parsed, this.registry, this.maxSteps);
    if (!validated.ok || !validated.plan) {
      return { errors: validated.errors, diagnosis };
    }
    if (canonical(validated.plan) === canonical(plan)) {
      return { errors: ["replanner returned an unchanged plan"], diagnosis };
    }
    return { plan: validated.plan, errors: validated.errors, diagnosis };
  }
};
function canonical(plan) {
  return JSON.stringify({
    steps: plan.steps.map((s) => ({ id: s.id, tool: s.tool, args: s.args })).sort((a, b) => a.id.localeCompare(b.id)),
    finalStep: plan.finalStep
  });
}

// evals/suite.ts
var SUITE = {
  fixtures: {
    files: {
      "data.csv": "item,qty\nwidget,12\ngadget,7\nsprocket,23\nflange,4\n",
      "notes.md": "The retro surfaced one theme. Deploys are slow because migrations run serially. Everything else was noise.\n"
    },
    http: {
      "https://example.com/user.json": '{"name": "Ada Lovelace", "role": "engineer", "id": 1815}'
    }
  },
  breakFirstAttempt: ["What is the average of the numbers in data.csv"],
  tasks: [
    {
      id: "arith-percent",
      goal: "Calculate 17% of 4820",
      expect: { kind: "number", value: 819.4, tolerance: 1e-3 },
      probes: ["single-step planning", "tool selection over llm_generate"]
    },
    {
      id: "http-json-path",
      goal: "Fetch https://example.com/user.json and report the field name",
      expect: { kind: "equals", value: "Ada Lovelace" },
      probes: ["two-step dependency", "cross-step data flow", "path extraction"]
    },
    {
      id: "file-aggregate-write",
      goal: "Sum the numbers in data.csv and write the total to out.txt",
      expect: { kind: "matches", value: "wrote .* to out.txt" },
      sideEffect: { file: "out.txt", matches: "^46$" },
      probes: ["three-step chain", "mutating tool", "typed reference passing"]
    },
    {
      id: "file-summarize",
      goal: "Summarize notes.md in one sentence",
      expect: { kind: "nonEmpty" },
      probes: ["read-then-generate", "llm tool as a plan node"]
    },
    {
      id: "replan-recovery",
      goal: "What is the average of the numbers in data.csv",
      expect: { kind: "number", value: 11.5, tolerance: 1e-3 },
      expectReplans: 1,
      probes: [
        "verification catches a wrong-tool plan",
        "replan recovers",
        "budget respected"
      ]
    }
  ]
};
function checkAnswer(answer, expect) {
  switch (expect.kind) {
    case "number": {
      const n = typeof answer === "number" ? answer : Number(String(answer).match(/-?\d+(\.\d+)?/)?.[0]);
      if (!Number.isFinite(n)) return { ok: false, why: `expected a number, got ${JSON.stringify(answer)}` };
      const ok = Math.abs(n - Number(expect.value)) <= (expect.tolerance ?? 1e-9);
      return { ok, why: ok ? "numeric match" : `expected ${expect.value}, got ${n}` };
    }
    case "equals": {
      const ok = String(answer).trim() === String(expect.value);
      return { ok, why: ok ? "exact match" : `expected "${expect.value}", got "${String(answer).slice(0, 80)}"` };
    }
    case "matches": {
      const ok = new RegExp(String(expect.value)).test(String(answer));
      return { ok, why: ok ? "pattern match" : `"${String(answer).slice(0, 80)}" does not match /${expect.value}/` };
    }
    case "nonEmpty": {
      const ok = answer !== void 0 && answer !== null && String(answer).trim().length > 0;
      return { ok, why: ok ? "non-empty" : "answer was empty" };
    }
  }
}

// evals/variants.ts
var ALL_TOOLS = [
  "calculator",
  "aggregate",
  "json_extract",
  "string_transform",
  "http_get",
  "read_file",
  "list_files",
  "write_file",
  "llm_generate"
];
var ALL_TASK_IDS = SUITE.tasks.map((t) => t.id);
var DEFAULT_VARIANT = {
  id: "reference",
  name: "Reference",
  tagline: "Every stage on. The configuration the README describes.",
  provider: "mock",
  tools: [...ALL_TOOLS],
  maxReplans: 2,
  maxSteps: 12,
  maxStepRetries: 2,
  maxPlanRepairs: 2,
  stepTimeoutMs: 3e4,
  concurrency: 4,
  verifySteps: true,
  verifierMode: "full",
  plannerSystemPrompt: "",
  verifierSystemPrompt: "",
  replannerSystemPrompt: "",
  tasks: [...ALL_TASK_IDS],
  customTasks: [],
  fixtures: []
};
var from = (over) => ({ ...DEFAULT_VARIANT, ...over, builtin: true });
var BASELINES = [
  from({
    id: "reference",
    name: "Reference",
    tagline: "Every stage on. The configuration the README describes.",
    claim: "The control. Plan is validated, every step is verified, failures get up to 2 repair cycles."
  }),
  from({
    id: "no-verifier",
    name: "No verifier",
    tagline: "Steps run, nothing checks whether the answer is right.",
    claim: "The interesting failure: a step that succeeds and is still wrong. Nothing throws, so the run reports success and hands back garbage. Compare its answer on replan-recovery against the reference.",
    verifySteps: false,
    verifierMode: "off"
  }),
  from({
    id: "structural-only",
    name: "Structural checks only",
    tagline: "Cheap checks kept, the LLM judge removed.",
    claim: 'The uncomfortable result. On this suite it also scores 5/5, at roughly a third of the LLM calls -- the goal text says "average of the numbers", the wrong answer contains no digits, and the free type check catches it before the judge is ever asked. The judge earns nothing here. That is a finding, not a bug, and it is the reason to run a harness instead of arguing.',
    verifierMode: "structural"
  }),
  from({
    id: "no-replan",
    name: "No repair budget",
    tagline: "Verification on, but a rejected plan is never fixed.",
    claim: 'Isolates replanning from verification. This one still detects the bad plan -- it just cannot do anything about it, so it fails loudly instead of silently. That is the difference between this and "No verifier".',
    maxReplans: 0
  }),
  from({
    id: "single-step",
    name: "Single step",
    tagline: "Plans capped at one step. No decomposition allowed.",
    claim: "A control for whether decomposition is doing any work. Anything needing a chain gets rejected by the validator before it runs.",
    maxSteps: 1
  }),
  from({
    id: "serial",
    name: "Serial execution",
    tagline: "Identical to Reference, but one step at a time.",
    claim: "Correctness is unchanged, which is the half of the claim that matters. The wall-time half does not show up under the mock provider, where a tool call costs microseconds and there is nothing to overlap. Run it against openrouter, where a step costs a network round trip, to see the difference the DAG is actually for.",
    concurrency: 1
  })
];
function normalizeVariant(raw) {
  const o = raw ?? {};
  const int = (v, lo, hi, dflt) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  const str = (v, max, dflt) => typeof v === "string" ? v.slice(0, max) : dflt;
  const tools = Array.isArray(o.tools) ? ALL_TOOLS.filter((t) => o.tools.includes(t)) : [...ALL_TOOLS];
  const tasks = Array.isArray(o.tasks) ? ALL_TASK_IDS.filter((t) => o.tasks.includes(t)) : [...ALL_TASK_IDS];
  const customTasks = normalizeCustomTasks(o.customTasks);
  const fixtures = normalizeFixtures(o.fixtures);
  const mode = o.verifierMode;
  const verifierMode = mode === "off" || mode === "structural" || mode === "full" ? mode : "full";
  return {
    id: str(o.id, 64, "custom").replace(/[^\w-]/g, "-") || "custom",
    name: str(o.name, 60, "Untitled variant").trim() || "Untitled variant",
    tagline: str(o.tagline, 160, ""),
    builtin: false,
    provider: o.provider === "openrouter" ? "openrouter" : "mock",
    model: str(o.model, 80, "") || void 0,
    // A registry with no tools cannot produce any valid plan, which makes for a
    // confusing run rather than an informative one.
    tools: tools.length ? tools : [...ALL_TOOLS],
    maxReplans: int(o.maxReplans, 0, 5, 2),
    maxSteps: int(o.maxSteps, 1, 24, 12),
    maxStepRetries: int(o.maxStepRetries, 0, 4, 2),
    maxPlanRepairs: int(o.maxPlanRepairs, 0, 4, 2),
    stepTimeoutMs: int(o.stepTimeoutMs, 500, 3e4, 3e4),
    concurrency: int(o.concurrency, 1, 8, 4),
    verifySteps: o.verifySteps !== false,
    verifierMode,
    plannerSystemPrompt: str(o.plannerSystemPrompt, 8e3, ""),
    verifierSystemPrompt: str(o.verifierSystemPrompt, 8e3, ""),
    replannerSystemPrompt: str(o.replannerSystemPrompt, 8e3, ""),
    // A configuration with no shipped tasks is fine as long as it brought its
    // own, so the fallback only applies when there is nothing to run at all.
    tasks: tasks.length || customTasks.length ? tasks : [...ALL_TASK_IDS],
    customTasks,
    fixtures
  };
}
var MAX_CUSTOM_TASKS = 12;
var MAX_FIXTURES = 12;
var MAX_FIXTURE_BYTES = 2e4;
function normalizeCustomTasks(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = /* @__PURE__ */ new Set();
  const out = [];
  for (const item of raw.slice(0, MAX_CUSTOM_TASKS)) {
    const o = item ?? {};
    const goal = typeof o.goal === "string" ? o.goal.trim().slice(0, 400) : "";
    if (!goal) continue;
    let id = (typeof o.id === "string" && o.id.trim() ? o.id : goal).toLowerCase().slice(0, 48).replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!id) id = `custom-${out.length + 1}`;
    while (seen.has(id) || ALL_TASK_IDS.includes(id)) id = `${id}-2`;
    seen.add(id);
    out.push({ id, goal, expect: normalizeExpect(o.expect), sideEffect: normalizeSideEffect(o.sideEffect) });
  }
  return out;
}
function normalizeExpect(raw) {
  const o = raw ?? {};
  const kind = o.kind;
  if (kind === "number") {
    const value = Number(o.value);
    return {
      kind: "number",
      value: Number.isFinite(value) ? value : 0,
      tolerance: Number.isFinite(Number(o.tolerance)) ? Math.abs(Number(o.tolerance)) : 1e-3
    };
  }
  if (kind === "equals") return { kind: "equals", value: String(o.value ?? "").slice(0, 400) };
  if (kind === "matches") return { kind: "matches", value: safePattern(o.value) };
  return { kind: "nonEmpty" };
}
function normalizeSideEffect(raw) {
  const o = raw ?? {};
  const file = typeof o.file === "string" ? o.file.trim().slice(0, 120) : "";
  if (!file) return void 0;
  return { file, matches: safePattern(o.matches) };
}
function safePattern(raw) {
  const src = typeof raw === "string" ? raw.slice(0, 200) : "";
  if (!src) return "(?!)";
  try {
    new RegExp(src);
    return src;
  } catch {
    return "(?!)";
  }
}
function normalizeFixtures(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw.slice(0, MAX_FIXTURES)) {
    const o = item ?? {};
    const path = typeof o.path === "string" ? o.path.trim().slice(0, 120) : "";
    if (!path) continue;
    if (path.startsWith("/") || path.includes("..") || /^[a-zA-Z]:/.test(path)) continue;
    out.push({ path, content: typeof o.content === "string" ? o.content.slice(0, MAX_FIXTURE_BYTES) : "" });
  }
  return out;
}
function tasksFor(variant) {
  const shipped = SUITE.tasks.filter((t) => variant.tasks.includes(t.id));
  const custom = (variant.customTasks ?? []).map((c) => ({
    id: c.id,
    goal: c.goal,
    expect: c.expect,
    sideEffect: c.sideEffect,
    probes: ["custom task"]
  }));
  return [...shipped, ...custom];
}
function fixturesFor(variant) {
  const files = { ...SUITE.fixtures.files };
  for (const f of variant.fixtures ?? []) files[f.path] = f.content;
  return files;
}

// src/registry/toolRegistry.ts
var ToolRegistry = class {
  tools = /* @__PURE__ */ new Map();
  register(tool) {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool registration: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    return this;
  }
  registerAll(tools) {
    for (const t of tools) this.register(t);
    return this;
  }
  get(name) {
    return this.tools.get(name);
  }
  names() {
    return [...this.tools.keys()];
  }
  list() {
    return [...this.tools.values()];
  }
  // Builds the tool list for the planner prompt.
  // Kept short on purpose: this text is sent again on every single planning
  // call, so extra words here cost tokens every time.
  describe() {
    return this.list().map((t) => {
      const params = Object.entries(t.parameters).map(([k, p]) => `${k}:${p.type}${p.required === false ? "?" : ""} -- ${p.description}`).join("; ");
      const flags = [
        t.mutating ? "MUTATING" : null,
        t.costHint && t.costHint !== "free" ? t.costHint.toUpperCase() : null
      ].filter(Boolean).join(",");
      return `- ${t.name}(${params || "no args"})${flags ? ` [${flags}]` : ""}
    ${t.description}`;
    }).join("\n");
  }
  // Returns a list of problems in plain English. Empty list = args are fine.
  validateArgs(toolName, args) {
    const tool = this.get(toolName);
    if (!tool) return [`unknown tool "${toolName}"; available: ${this.names().join(", ")}`];
    const problems = [];
    for (const [key, spec] of Object.entries(tool.parameters)) {
      const val = args[key];
      if (val === void 0 || val === null) {
        if (spec.required !== false) problems.push(`${toolName}: missing required arg "${key}"`);
        continue;
      }
      if (typeof val === "string" && /\{\{[\w.[\]]+\}\}/.test(val)) continue;
      if (!matchesType(val, spec.type)) {
        problems.push(`${toolName}: arg "${key}" should be ${spec.type}, got ${typeName(val)}`);
      }
    }
    for (const key of Object.keys(args)) {
      if (!(key in tool.parameters)) {
        problems.push(
          `${toolName}: unknown arg "${key}"; expected one of ${Object.keys(tool.parameters).join(", ")}`
        );
      }
    }
    return problems;
  }
};
function matchesType(val, type) {
  switch (type) {
    case "array":
      return Array.isArray(val);
    case "object":
      return typeof val === "object" && val !== null && !Array.isArray(val);
    case "number":
      return typeof val === "number" && Number.isFinite(val);
    default:
      return typeof val === type;
  }
}
function typeName(val) {
  return Array.isArray(val) ? "array" : val === null ? "null" : typeof val;
}

// src/tools/builtins.ts
function builtinTools(opts) {
  const ws = opts.workspace;
  return [
    {
      name: "calculator",
      description: "Evaluate an arithmetic expression. Supports + - * / % ^ and parentheses.",
      costHint: "free",
      parameters: {
        expression: { type: "string", description: 'e.g. "17 / 100 * 4820"' }
      },
      async run(args) {
        return evalExpression(String(args.expression));
      }
    },
    {
      name: "aggregate",
      description: "Extract every number from a blob of text and reduce it (sum, mean, min, max, count).",
      costHint: "free",
      parameters: {
        text: { type: "string", description: "text or CSV containing numbers" },
        op: { type: "string", description: "sum | mean | min | max | count" }
      },
      async run(args) {
        const nums = String(args.text).match(/-?\d+(?:\.\d+)?/g)?.map(Number) ?? [];
        if (!nums.length) throw new Error("no numbers found in text");
        switch (String(args.op)) {
          case "sum":
            return nums.reduce((a, b) => a + b, 0);
          case "mean":
            return nums.reduce((a, b) => a + b, 0) / nums.length;
          case "min":
            return Math.min(...nums);
          case "max":
            return Math.max(...nums);
          case "count":
            return nums.length;
          default:
            throw new Error(`unsupported op "${args.op}"`);
        }
      }
    },
    {
      name: "json_extract",
      description: 'Read a dotted path out of a JSON value, e.g. "user.address.city" or "items[0].id".',
      costHint: "free",
      parameters: {
        data: { type: "string", description: "JSON text, or a {{step}} reference to it" },
        path: { type: "string", description: "dotted path; empty string returns the whole value" }
      },
      async run(args) {
        const raw = args.data;
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        return getPath(parsed, String(args.path ?? ""));
      }
    },
    {
      name: "string_transform",
      description: "Transform text: upper, lower, trim, slug, wordcount, reverse.",
      costHint: "free",
      parameters: {
        text: { type: "string", description: "input text" },
        op: { type: "string", description: "upper | lower | trim | slug | wordcount | reverse" }
      },
      async run(args) {
        const t = String(args.text);
        switch (String(args.op)) {
          case "upper":
            return t.toUpperCase();
          case "lower":
            return t.toLowerCase();
          case "trim":
            return t.trim();
          case "slug":
            return t.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
          case "wordcount":
            return t.trim().split(/\s+/).filter(Boolean).length;
          case "reverse":
            return [...t].reverse().join("");
          default:
            throw new Error(`unsupported op "${args.op}"`);
        }
      }
    },
    {
      name: "http_get",
      description: "HTTP GET a URL and return the response body as text.",
      costHint: "cheap",
      parameters: { url: { type: "string", description: "absolute http(s) URL" } },
      async run(args, ctx) {
        const url = String(args.url);
        const fixture = opts.httpFixtures?.[url];
        if (fixture !== void 0) {
          ctx.log("http_get served from fixture", { url });
          return fixture;
        }
        if (opts.allowNetwork === false) {
          throw new Error(`network disabled and no fixture registered for ${url}`);
        }
        const res = await fetch(url, { signal: ctx.signal });
        if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
        return await res.text();
      }
    },
    {
      name: "read_file",
      description: "Read a UTF-8 file from the workspace.",
      costHint: "free",
      parameters: { path: { type: "string", description: "workspace-relative path" } },
      async run(args) {
        return await ws.read(String(args.path ?? ""));
      }
    },
    {
      name: "list_files",
      description: "List files in a workspace directory.",
      costHint: "free",
      parameters: {
        path: { type: "string", description: "workspace-relative directory", required: false }
      },
      async run(args) {
        return await ws.list(args.path ?? ".");
      }
    },
    {
      name: "write_file",
      description: "Write UTF-8 text to a workspace file, creating parent directories.",
      mutating: true,
      costHint: "free",
      parameters: {
        path: { type: "string", description: "workspace-relative path" },
        content: { type: "string", description: "text to write" }
      },
      async run(args) {
        const content = typeof args.content === "string" ? args.content : JSON.stringify(args.content);
        await ws.write(String(args.path ?? ""), content);
        return `wrote ${content.length} bytes to ${args.path}`;
      }
    },
    {
      name: "llm_generate",
      description: "Ask the language model directly. Use only when no other tool fits -- summarising, rewriting, open-ended reasoning.",
      costHint: "expensive",
      parameters: {
        prompt: { type: "string", description: "a self-contained instruction" }
      },
      async run(args, ctx) {
        const res = await ctx.llm.complete(
          [{ role: "user", content: String(args.prompt) }],
          { temperature: 0.2, signal: ctx.signal }
        );
        return res.text.trim();
      }
    }
  ];
}
function getPath(obj, path) {
  if (!path) return obj;
  let cur = obj;
  for (const key of path.split(".").flatMap(splitIndexes)) {
    if (cur === null || cur === void 0) {
      throw new Error(`path "${path}" not found (stopped at "${key}")`);
    }
    cur = cur[key];
  }
  if (cur === void 0) throw new Error(`path "${path}" resolved to undefined`);
  return cur;
}
function splitIndexes(seg) {
  const parts = [];
  const m = seg.match(/^([^[]*)((?:\[\d+\])*)$/);
  if (!m) return [seg];
  if (m[1]) parts.push(m[1]);
  for (const idx of m[2].matchAll(/\[(\d+)\]/g)) parts.push(idx[1]);
  return parts;
}
function evalExpression(expr) {
  const scanner = /\d+\.?\d*|[-+*/%^()]|\s+/y;
  const tokens = [];
  let pos = 0;
  while (pos < expr.length) {
    scanner.lastIndex = pos;
    const m = scanner.exec(expr);
    if (!m) throw new Error(`unexpected token "${expr[pos]}" at position ${pos} in: ${expr}`);
    tokens.push(m[0]);
    pos = scanner.lastIndex;
  }
  if (!tokens.length) throw new Error(`cannot parse expression: ${expr}`);
  const prec = {
    "+": 1,
    "-": 1,
    "*": 2,
    "/": 2,
    "%": 2,
    "u-": 3,
    "u+": 3,
    "^": 4
  };
  const rightAssoc = /* @__PURE__ */ new Set(["^", "u-", "u+"]);
  const unary = /* @__PURE__ */ new Set(["u-", "u+"]);
  const out = [];
  const ops = [];
  let prevWasValue = false;
  for (const raw of tokens) {
    const t = raw.trim();
    if (!t) continue;
    if (/^\d/.test(t)) {
      out.push(Number(t));
      prevWasValue = true;
    } else if (t === "(") {
      ops.push(t);
      prevWasValue = false;
    } else if (t === ")") {
      while (ops.length && ops[ops.length - 1] !== "(") out.push(ops.pop());
      if (!ops.length) throw new Error(`unbalanced parentheses in: ${expr}`);
      ops.pop();
      prevWasValue = true;
    } else if (t in prec) {
      const op = !prevWasValue && (t === "-" || t === "+") ? `u${t}` : t;
      while (ops.length) {
        const top = ops[ops.length - 1];
        if (top === "(") break;
        const higher = prec[top] > prec[op];
        const equal = prec[top] === prec[op] && !rightAssoc.has(op);
        if (!higher && !equal) break;
        out.push(ops.pop());
      }
      ops.push(op);
      prevWasValue = false;
    } else {
      throw new Error(`unexpected token "${t}" in expression`);
    }
  }
  while (ops.length) {
    const op = ops.pop();
    if (op === "(") throw new Error(`unbalanced parentheses in: ${expr}`);
    out.push(op);
  }
  const stack = [];
  for (const tok of out) {
    if (typeof tok === "number") {
      stack.push(tok);
      continue;
    }
    if (unary.has(tok)) {
      const x = stack.pop();
      if (x === void 0) throw new Error(`malformed expression: ${expr}`);
      stack.push(tok === "u-" ? -x : x);
      continue;
    }
    const b = stack.pop();
    const a = stack.pop();
    if (a === void 0 || b === void 0) throw new Error(`malformed expression: ${expr}`);
    switch (tok) {
      case "+":
        stack.push(a + b);
        break;
      case "-":
        stack.push(a - b);
        break;
      case "*":
        stack.push(a * b);
        break;
      case "/":
        if (b === 0) throw new Error("division by zero");
        stack.push(a / b);
        break;
      case "%":
        if (b === 0) throw new Error("modulo by zero");
        stack.push(a % b);
        break;
      case "^":
        stack.push(a ** b);
        break;
    }
  }
  if (stack.length !== 1) throw new Error(`malformed expression: ${expr}`);
  return stack[0];
}

// src/executor/executor.ts
var TRANSIENT = /timeout|timed out|ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up|rate.?limit|429|50[234]/i;
var Executor = class {
  registry;
  llm;
  opts;
  constructor(registry, llm, opts = {}) {
    this.registry = registry;
    this.llm = llm;
    this.opts = opts;
  }
  async run(plan, state) {
    const concurrency = Math.max(1, this.opts.concurrency ?? 4);
    const results = state?.results ?? /* @__PURE__ */ new Map();
    const outputs = state?.outputs ?? /* @__PURE__ */ new Map();
    const pending = new Map(plan.steps.map((s) => [s.id, s]));
    for (const id of results.keys()) {
      if (results.get(id)?.status === "ok") pending.delete(id);
    }
    const running = /* @__PURE__ */ new Set();
    let blocked = false;
    while (pending.size || running.size) {
      const ready = [...pending.values()].filter(
        (s) => s.dependsOn.every((d) => results.get(d)?.status === "ok")
      );
      if (!ready.length && !running.size) {
        for (const step of pending.values()) {
          results.set(step.id, {
            stepId: step.id,
            tool: step.tool,
            status: "skipped",
            error: `blocked by failed dependency (${step.dependsOn.join(", ")})`,
            attempts: 0,
            ms: 0
          });
        }
        blocked = true;
        break;
      }
      for (const step of ready.slice(0, concurrency - running.size)) {
        pending.delete(step.id);
        const task = (async () => {
          const res = await this.runStep(step, outputs);
          results.set(step.id, res);
          if (res.status === "ok") outputs.set(step.id, res.output);
        })().then(() => {
          running.delete(task);
        });
        running.add(task);
      }
      if (running.size) await Promise.race(running);
    }
    if (blocked) this.opts.emit?.({ phase: "execute", level: "warn", msg: "execution halted: unsatisfiable dependencies" });
    return { results, outputs };
  }
  async runStep(step, outputs) {
    const tool = this.registry.get(step.tool);
    const maxRetries = tool.mutating ? 0 : this.opts.maxStepRetries ?? 2;
    const started = performance.now();
    let attempts = 0;
    let lastError = "";
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts++;
      const controller = new AbortController();
      const timeout = setTimeout(
        () => controller.abort(),
        this.opts.stepTimeoutMs ?? 3e4
      );
      try {
        const args = resolveRefs(step.args, outputs);
        this.opts.emit?.({ phase: "execute", level: "info", msg: `-> ${step.id} ${step.tool}`, data: args });
        const output = await tool.run(args, {
          llm: this.llm,
          signal: controller.signal,
          log: (msg, data) => this.opts.emit?.({ phase: "execute", level: "info", msg: `   ${msg}`, data })
        });
        return {
          stepId: step.id,
          tool: step.tool,
          status: "ok",
          output,
          attempts,
          ms: performance.now() - started
        };
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
        const transient = TRANSIENT.test(lastError) || controller.signal.aborted;
        this.opts.emit?.({
          phase: "execute",
          level: "warn",
          msg: `   ${step.id} failed (${transient ? "transient" : "semantic"}): ${lastError}`
        });
        if (!transient || attempt === maxRetries) break;
        await new Promise((r) => setTimeout(r, 200 * 2 ** attempt));
      } finally {
        clearTimeout(timeout);
      }
    }
    return {
      stepId: step.id,
      tool: step.tool,
      status: "failed",
      error: lastError,
      attempts,
      ms: performance.now() - started
    };
  }
};
function resolveRefs(value, outputs) {
  if (typeof value === "string") {
    const whole = value.match(/^\s*\{\{\s*([A-Za-z0-9_]+)((?:\.[\w[\]]+)*)\s*\}\}\s*$/);
    if (whole) return lookup(whole[1], whole[2], outputs);
    return value.replace(REF_PATTERN, (_m, id, path) => {
      const v = lookup(id, path, outputs);
      return typeof v === "string" ? v : JSON.stringify(v);
    });
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, outputs));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, resolveRefs(v, outputs)])
    );
  }
  return value;
}
function lookup(id, path, outputs) {
  if (!outputs.has(id)) throw new Error(`reference {{${id}}} has no value: step "${id}" did not produce output`);
  const base = outputs.get(id);
  if (!path) return base;
  const clean = path.replace(/^\./, "");
  const target = typeof base === "string" ? tryParse(base) : base;
  return getPath(target, clean);
}
function tryParse(s) {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

// src/observability/trace.ts
var Tracer = class {
  events = [];
  t0 = performance.now();
  onEvent;
  constructor(onEvent) {
    this.onEvent = onEvent;
  }
  emit(e) {
    const full = { ...e, t: Math.round(performance.now() - this.t0) };
    this.events.push(full);
    this.onEvent?.(full);
  }
  all() {
    return this.events;
  }
  elapsed() {
    return performance.now() - this.t0;
  }
};

// src/llm/mock.ts
var MockProvider = class {
  name = "mock";
  planAttempts = /* @__PURE__ */ new Map();
  script;
  constructor(script = {}) {
    this.script = script;
  }
  async complete(messages, _opts) {
    const joined = messages.map((m) => m.content).join("\n");
    const last = messages[messages.length - 1]?.content ?? "";
    let text;
    if (joined.includes("<<PLANNER>>")) text = this.plan(last, false);
    else if (joined.includes("<<REPLANNER>>")) text = this.plan(last, true);
    else if (joined.includes("<<VERIFIER>>")) text = this.verify(last);
    else text = this.generate(last);
    return {
      text,
      // Rough char/4 estimate. Enough to compare runs; not a billing source.
      promptTokens: Math.ceil(joined.length / 4),
      completionTokens: Math.ceil(text.length / 4)
    };
  }
  goalOf(prompt) {
    const m = prompt.match(/GOAL:\s*(.+)/);
    return (m?.[1] ?? prompt).trim();
  }
  plan(prompt, isReplan) {
    const goal = this.goalOf(prompt);
    const scripted = this.script.plans?.[goal];
    if (scripted && !isReplan) return JSON.stringify(scripted);
    const n = (this.planAttempts.get(goal) ?? 0) + 1;
    this.planAttempts.set(goal, n);
    const shouldBreak = !isReplan && n === 1 && (this.script.breakFirstAttempt ?? []).includes(goal);
    return JSON.stringify(this.derivePlan(goal, shouldBreak));
  }
  // Picks a plan by looking for keywords in the goal.
  // Very crude on purpose -- a real model handles this properly. All this
  // needs to do is produce valid plans so the engine has something to run.
  derivePlan(goal, broken) {
    const g = goal.toLowerCase();
    const steps = [];
    let final = "s1";
    const num = (re) => goal.match(re)?.[1];
    const url = num(/(https?:\/\/\S+)/);
    const file = num(/([\w.-]+\.(?:txt|csv|json|md))/);
    if (broken) {
      return {
        goal,
        steps: [
          { id: "s1", tool: "string_transform", args: { text: goal, op: "upper" }, dependsOn: [], expects: "the answer to the goal" }
        ],
        finalStep: "s1"
      };
    }
    if (url) {
      steps.push({ id: "s1", tool: "http_get", args: { url }, dependsOn: [], rationale: "goal names a URL" });
      const field = num(/field\s+"?([\w.]+)"?/) ?? num(/the\s+"?([\w.]+)"?\s+field/);
      if (field) {
        steps.push({ id: "s2", tool: "json_extract", args: { data: "{{s1}}", path: field }, dependsOn: ["s1"], expects: `the value of ${field}` });
        final = "s2";
      }
    } else if (file && /\b(sum|total|average|mean|count)\b/.test(g)) {
      steps.push({ id: "s1", tool: "read_file", args: { path: file }, dependsOn: [] });
      const op = /\b(average|mean)\b/.test(g) ? "mean" : /\bcount\b/.test(g) ? "count" : "sum";
      steps.push({ id: "s2", tool: "aggregate", args: { text: "{{s1}}", op }, dependsOn: ["s1"], expects: `the ${op} of the numbers` });
      final = "s2";
      if (/write|save/.test(g)) {
        const out = goal.match(/(?:to|into)\s+([\w.-]+\.\w+)/)?.[1] ?? "out.txt";
        steps.push({ id: "s3", tool: "write_file", args: { path: out, content: "{{s2}}" }, dependsOn: ["s2"], expects: "confirmation the file was written" });
        final = "s3";
      }
    } else if (file) {
      steps.push({ id: "s1", tool: "read_file", args: { path: file }, dependsOn: [] });
      steps.push({ id: "s2", tool: "llm_generate", args: { prompt: `${goal}

CONTENT:
{{s1}}` }, dependsOn: ["s1"], expects: "a direct answer to the goal" });
      final = "s2";
    } else if (/[\d)]\s*[-+*/%]|percent|% of|calculate|compute/.test(g)) {
      steps.push({ id: "s1", tool: "calculator", args: { expression: toExpression(goal) }, dependsOn: [], expects: "a numeric result" });
    } else {
      steps.push({ id: "s1", tool: "llm_generate", args: { prompt: goal }, dependsOn: [], expects: "a direct answer" });
    }
    return { goal, steps, finalStep: final };
  }
  verify(prompt) {
    const out = prompt.match(/OUTPUT:\s*([\s\S]*?)(?:\n[A-Z]+:|$)/)?.[1]?.trim() ?? "";
    const expects = prompt.match(/EXPECTATION:\s*(.+)/)?.[1]?.trim() ?? "";
    if (!out || out === "undefined" || out === "null") {
      return JSON.stringify({ passed: false, reason: "empty output", confidence: 0.95 });
    }
    if (/^error/i.test(out)) {
      return JSON.stringify({ passed: false, reason: "output is an error", confidence: 0.95 });
    }
    if (/\b(numeric|number|sum|total|mean|count)\b/i.test(expects) && !/-?\d/.test(out)) {
      return JSON.stringify({ passed: false, reason: "expected a number, got none", confidence: 0.9 });
    }
    if (out === out.toUpperCase() && out.length > 20 && /[A-Z]{4}/.test(out)) {
      return JSON.stringify({ passed: false, reason: "output restates the goal instead of answering it", confidence: 0.8 });
    }
    return JSON.stringify({ passed: true, reason: "output is non-empty and well-formed", confidence: 0.7 });
  }
  generate(prompt) {
    for (const [key, val] of Object.entries(this.script.generations ?? {})) {
      if (prompt.includes(key)) return val;
    }
    const content = prompt.match(/CONTENT:\n([\s\S]*)/)?.[1]?.trim();
    if (content) {
      const first = content.split(/(?<=[.!?])\s/)[0] ?? content;
      return first.slice(0, 200);
    }
    return `[mock] ${prompt.slice(0, 120)}`;
  }
};
function toExpression(goal) {
  const pct = goal.match(/([\d.]+)\s*%\s*of\s*([\d.,]+)/i);
  if (pct) return `${pct[1]} / 100 * ${pct[2].replace(/,/g, "")}`;
  const expr = goal.match(/([-\d.()+*/%^\s]{3,})/)?.[1]?.trim();
  return expr && /\d/.test(expr) ? expr : "0";
}

// src/llm/openrouter.ts
var env = (key) => (typeof process !== "undefined" ? process.env?.[key] : void 0) ?? "";
var OpenRouterProvider = class {
  name;
  model;
  apiKey;
  baseUrl;
  constructor(model = env("OPENROUTER_MODEL") || "anthropic/claude-sonnet-4.5", apiKey = env("OPENROUTER_API_KEY"), baseUrl = "https://openrouter.ai/api/v1") {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    if (!this.apiKey) {
      throw new Error("no OpenRouter API key (set OPENROUTER_API_KEY, or pass one in)");
    }
    this.name = `openrouter:${this.model}`;
  }
  async complete(messages, opts = {}) {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        // temperature 0 by default. Planning isn't creative writing, and if a
        // run fails I want to be able to reproduce it instead of just retrying
        // and hoping for a different result.
        temperature: opts.temperature ?? 0,
        max_tokens: opts.maxTokens ?? 2048,
        ...opts.json ? { response_format: { type: "json_object" } } : {}
      }),
      signal: opts.signal
    });
    if (!res.ok) {
      throw new Error(`openrouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }
    const body = await res.json();
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== "string") throw new Error("openrouter: empty completion");
    return {
      text,
      promptTokens: body.usage?.prompt_tokens ?? 0,
      completionTokens: body.usage?.completion_tokens ?? 0
    };
  }
};

// src/index.ts
var Orchestrator = class {
  llm;
  planner;
  executor;
  verifier;
  replanner;
  registry;
  config;
  constructor(registry, provider, config = {}) {
    this.registry = registry;
    this.config = config;
    this.llm = new InstrumentedProvider(provider);
    const maxSteps = config.maxSteps ?? 12;
    this.planner = new Planner(this.llm, registry, {
      maxSteps,
      maxRepairs: config.maxPlanRepairs,
      systemPrompt: config.plannerSystemPrompt
    });
    this.executor = new Executor(registry, this.llm, {
      concurrency: config.concurrency ?? 4,
      maxStepRetries: config.maxStepRetries ?? 2,
      stepTimeoutMs: config.stepTimeoutMs ?? 3e4
    });
    this.verifier = new Verifier(this.llm, config.verifierMode ?? "full", config.verifierSystemPrompt);
    this.replanner = new Replanner(this.llm, registry, maxSteps, config.replannerSystemPrompt);
  }
  async run(goal) {
    const tracer = new Tracer(this.config.onEvent);
    const maxReplans = this.config.maxReplans ?? 2;
    const executor = new Executor(this.registry, this.llm, {
      concurrency: this.config.concurrency ?? 4,
      maxStepRetries: this.config.maxStepRetries ?? 2,
      stepTimeoutMs: this.config.stepTimeoutMs ?? 3e4,
      emit: (e) => tracer.emit(e)
    });
    tracer.emit({ phase: "plan", level: "info", msg: `planning: ${goal}` });
    const planned = await this.planner.plan(goal, (msg, data) => tracer.emit({ phase: "validate", level: "warn", msg, data }));
    if (!planned.plan) {
      tracer.emit({ phase: "plan", level: "error", msg: "no valid plan produced", data: planned.errors });
      return this.fail(goal, tracer, planned.errors.join("; "));
    }
    let plan = planned.plan;
    tracer.emit({
      phase: "plan",
      level: "info",
      msg: `plan accepted: ${plan.steps.length} steps (${planned.attempts} attempt${planned.attempts > 1 ? "s" : ""})`,
      // The whole plan, not a summary of it. A trace you cannot reconstruct the
      // run from is decoration.
      data: { plan, attempts: planned.attempts }
    });
    let carry;
    let replans = 0;
    let lastDiagnosis = "";
    for (; ; ) {
      const state = await executor.run(plan, carry);
      const stepResults = plan.steps.map((s) => state.results.get(s.id)).filter(Boolean);
      if (this.config.verifySteps !== false) {
        tracer.emit({ phase: "verify", level: "info", msg: "verifying steps" });
        for (const step of plan.steps) {
          const r = state.results.get(step.id);
          if (!r || r.status === "skipped") continue;
          r.verdict = await this.verifier.verifyStep(step, r);
          if (!r.verdict.passed) {
            tracer.emit({
              phase: "verify",
              level: "warn",
              msg: `step ${step.id} failed verification: ${r.verdict.reason}`
            });
          }
        }
      }
      const finalResult = state.results.get(plan.finalStep);
      const answer = finalResult?.output;
      const stepsBad = stepResults.some(
        (r) => r.status === "failed" || r.status === "skipped" || r.verdict?.passed === false
      );
      let verdict;
      if (!stepsBad && finalResult?.status === "ok") {
        verdict = await this.verifier.verifyGoal(goal, answer);
        tracer.emit({
          phase: "verify",
          level: verdict.passed ? "info" : "warn",
          msg: `goal verdict: ${verdict.passed ? "pass" : "fail"} -- ${verdict.reason}`
        });
      }
      if (!stepsBad && verdict?.passed) {
        tracer.emit({ phase: "finish", level: "info", msg: "goal satisfied" });
        return {
          goal,
          success: true,
          answer,
          plan,
          steps: stepResults,
          replans,
          verdict,
          usage: this.llm.usage(),
          ms: tracer.elapsed(),
          events: tracer.all()
        };
      }
      if (replans >= maxReplans) {
        tracer.emit({ phase: "finish", level: "error", msg: `replan budget exhausted (${maxReplans})` });
        return {
          goal,
          success: false,
          answer,
          plan,
          steps: stepResults,
          replans,
          verdict,
          usage: this.llm.usage(),
          ms: tracer.elapsed(),
          events: tracer.all()
        };
      }
      replans++;
      tracer.emit({ phase: "replan", level: "warn", msg: `replan ${replans}/${maxReplans}` });
      const repaired = await this.replanner.replan(
        goal,
        plan,
        state.results,
        verdict && !verdict.passed ? verdict.reason : void 0
      );
      lastDiagnosis = repaired.diagnosis;
      if (!repaired.plan) {
        tracer.emit({ phase: "replan", level: "error", msg: "replan failed", data: repaired.errors });
        return {
          goal,
          success: false,
          answer,
          plan,
          steps: stepResults,
          replans,
          verdict,
          usage: this.llm.usage(),
          ms: tracer.elapsed(),
          events: tracer.all()
        };
      }
      carry = carryOver(plan, repaired.plan, state);
      plan = repaired.plan;
      tracer.emit({
        phase: "replan",
        level: "info",
        msg: `new plan: ${plan.steps.length} steps, reusing ${carry.outputs.size} completed`,
        data: { plan, diagnosis: lastDiagnosis, carried: [...carry.outputs.keys()] }
      });
    }
  }
  fail(goal, tracer, reason) {
    return {
      goal,
      success: false,
      plan: { goal, steps: [], finalStep: "" },
      steps: [],
      replans: 0,
      verdict: { passed: false, reason, confidence: 1 },
      usage: this.llm.usage(),
      ms: tracer.elapsed(),
      events: tracer.all()
    };
  }
};
function carryOver(oldPlan, newPlan, state) {
  const oldById = new Map(oldPlan.steps.map((s) => [s.id, s]));
  const results = /* @__PURE__ */ new Map();
  const outputs = /* @__PURE__ */ new Map();
  for (const step of newPlan.steps) {
    const prev = oldById.get(step.id);
    const res = state.results.get(step.id);
    if (!prev || !res || res.status !== "ok") continue;
    if (prev.tool !== step.tool) continue;
    if (JSON.stringify(prev.args) !== JSON.stringify(step.args)) continue;
    results.set(step.id, res);
    outputs.set(step.id, res.output);
  }
  return { results, outputs };
}

// evals/harness.ts
function makeProvider(variant, apiKey) {
  if (variant.provider === "openrouter") {
    return new OpenRouterProvider(variant.model || void 0, apiKey || void 0);
  }
  return new MockProvider({ breakFirstAttempt: SUITE.breakFirstAttempt });
}
function makeRegistry(variant, workspace) {
  const all = builtinTools({
    workspace,
    httpFixtures: SUITE.fixtures.http,
    // Not negotiable on the hosted harness. Goals are visitor-supplied, and a
    // tool that will GET any URL handed to it is an open proxy.
    allowNetwork: false
  });
  return new ToolRegistry().registerAll(all.filter((t) => variant.tools.includes(t.name)));
}
function orchestratorFor(variant, workspace, apiKey) {
  return new Orchestrator(makeRegistry(variant, workspace), makeProvider(variant, apiKey), {
    maxReplans: variant.maxReplans,
    maxSteps: variant.maxSteps,
    maxStepRetries: variant.maxStepRetries,
    maxPlanRepairs: variant.maxPlanRepairs,
    stepTimeoutMs: variant.stepTimeoutMs,
    concurrency: variant.concurrency,
    verifySteps: variant.verifySteps,
    verifierMode: variant.verifierMode,
    plannerSystemPrompt: variant.plannerSystemPrompt || void 0,
    verifierSystemPrompt: variant.verifierSystemPrompt || void 0,
    replannerSystemPrompt: variant.replannerSystemPrompt || void 0
  });
}
function render(v, max = 400) {
  if (v === void 0) return "(none)";
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}...` : s;
}
async function runTask(task, opts) {
  const { variant, workspace } = opts;
  await workspace.reset(fixturesFor(variant));
  const base = {
    id: task.id,
    goal: task.goal,
    probes: task.probes,
    expectedReplans: task.expectReplans
  };
  let run;
  try {
    run = await orchestratorFor(variant, workspace, opts.apiKey).run(task.goal);
  } catch (err) {
    return {
      ...base,
      passed: false,
      reason: `orchestrator threw: ${err.message}`,
      planValid: false,
      steps: 0,
      replans: 0,
      verifierCaught: 0,
      ms: 0,
      promptTokens: 0,
      completionTokens: 0,
      llmCalls: 0,
      answer: "(none)",
      workspace: []
    };
  }
  const checks = [];
  let ok = run.success;
  if (!ok) checks.push("run reported failure");
  const answerCheck = checkAnswer(run.answer, task.expect);
  if (!answerCheck.ok) {
    ok = false;
    checks.push(answerCheck.why);
  }
  if (task.sideEffect) {
    try {
      const content = await workspace.read(task.sideEffect.file);
      if (!new RegExp(task.sideEffect.matches).test(content.trim())) {
        ok = false;
        checks.push(`${task.sideEffect.file} contains "${content.trim()}", expected /${task.sideEffect.matches}/`);
      }
    } catch {
      ok = false;
      checks.push(`side-effect file ${task.sideEffect.file} was not written`);
    }
  }
  if (task.expectReplans !== void 0 && run.replans !== task.expectReplans) {
    ok = false;
    checks.push(`expected ${task.expectReplans} replan(s), observed ${run.replans}`);
  }
  return {
    ...base,
    passed: ok,
    reason: ok ? answerCheck.why : checks.join("; "),
    planValid: run.plan.steps.length > 0,
    steps: run.steps.length,
    replans: run.replans,
    // Counted from the trace, not from the final step list: after a replan the
    // steps array describes the NEW plan, so the rejection that caused the
    // replan would otherwise vanish from the metric meant to measure it.
    verifierCaught: run.events.filter((e) => e.phase === "verify" && e.level === "warn").length,
    ms: run.ms,
    promptTokens: run.usage.promptTokens,
    completionTokens: run.usage.completionTokens,
    llmCalls: run.usage.calls,
    answer: render(run.answer),
    workspace: await workspace.snapshot(),
    run: opts.includeRun ? run : void 0
  };
}
function summarize(outcomes) {
  const n = Math.max(1, outcomes.length);
  const sum = (f) => outcomes.reduce((a, o) => a + f(o), 0);
  const passed = outcomes.filter((o) => o.passed).length;
  return {
    tasks: outcomes.length,
    passed,
    successRate: passed / n,
    planValidity: outcomes.filter((o) => o.planValid).length / n,
    meanSteps: sum((o) => o.steps) / n,
    replanRate: sum((o) => o.replans) / n,
    verifierCaught: sum((o) => o.verifierCaught),
    llmCallsPerTask: sum((o) => o.llmCalls) / n,
    promptTokensPerTask: sum((o) => o.promptTokens) / n,
    completionTokensPerTask: sum((o) => o.completionTokens) / n,
    msPerTask: sum((o) => o.ms) / n,
    totalMs: sum((o) => o.ms)
  };
}

// web/browser.ts
var MAX_GOAL_CHARS = 400;
function meta() {
  const registry = makeRegistry(
    { ...DEFAULT_VARIANT, tools: [...ALL_TOOLS] },
    new MemoryWorkspace()
  );
  return {
    tools: registry.list().map((t) => ({
      name: t.name,
      description: t.description,
      mutating: Boolean(t.mutating),
      costHint: t.costHint ?? "free",
      parameters: Object.entries(t.parameters).map(([name, p]) => ({
        name,
        type: p.type,
        required: p.required !== false,
        description: p.description
      }))
    })),
    tasks: SUITE.tasks.map((t) => ({
      id: t.id,
      goal: t.goal,
      probes: t.probes,
      expect: t.expect,
      sideEffect: t.sideEffect ?? null,
      expectReplans: t.expectReplans ?? null
    })),
    fixtures: {
      files: Object.entries(SUITE.fixtures.files).map(([path, content]) => ({ path, content })),
      http: Object.keys(SUITE.fixtures.http)
    },
    baselines: BASELINES,
    defaults: DEFAULT_VARIANT,
    prompts: {
      planner: SYSTEM,
      verifier: SYSTEM2,
      replanner: SYSTEM3
    }
  };
}
function tasksOf(rawVariant) {
  return tasksFor(normalizeVariant(rawVariant));
}
async function runHarnessTask(rawVariant, taskId, apiKey) {
  const variant = normalizeVariant(rawVariant);
  const task = tasksFor(variant).find((t) => t.id === taskId);
  if (!task) throw new Error(`unknown task "${taskId}"`);
  requireKey(variant, apiKey);
  return await runTask(task, {
    variant,
    workspace: new MemoryWorkspace(),
    apiKey,
    includeRun: true
  });
}
async function runGoal(rawVariant, goal, apiKey) {
  const variant = normalizeVariant(rawVariant);
  const trimmed = String(goal ?? "").trim();
  if (!trimmed) throw new Error("goal is required");
  if (trimmed.length > MAX_GOAL_CHARS) {
    throw new Error(`goal is ${trimmed.length} characters; the limit is ${MAX_GOAL_CHARS}`);
  }
  requireKey(variant, apiKey);
  const workspace = new MemoryWorkspace();
  await workspace.reset(fixturesFor(variant));
  const run = await orchestratorFor(variant, workspace, apiKey).run(trimmed);
  return { run, answer: render(run.answer), workspace: await workspace.snapshot() };
}
function requireKey(variant, apiKey) {
  if (variant.provider === "openrouter" && !apiKey?.trim()) {
    throw new Error("the openrouter provider needs your own API key");
  }
}
export {
  BASELINES,
  DEFAULT_VARIANT,
  SUITE,
  meta,
  normalizeVariant,
  runGoal,
  runHarnessTask,
  summarize,
  tasksOf
};
//# sourceMappingURL=engine.js.map
