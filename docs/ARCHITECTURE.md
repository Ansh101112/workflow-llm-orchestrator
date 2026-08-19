# Architecture

The design constraint everything follows from: **a language model is an
unreliable component in an otherwise deterministic system.** So it is confined
to one job — emitting data — and every boundary it touches is checked.

Literature this builds on, and where it deliberately diverges, is in
[`RELATED_WORK.md`](RELATED_WORK.md).

## Phases

### 1. Plan (`src/planner/`)

The model receives the goal and a rendered tool catalogue and returns a JSON DAG.
It never receives the ability to act.

Two things happen to that response before anything else sees it:

**JSON rescue** (`extractJSON`). Models fence JSON, prefix it with prose, or add
commentary despite a "JSON only" instruction. Brace-matching that is aware of
strings and escapes is more reliable than a regex — and far more reliable than
trusting the instruction.

**Validation** (`validatePlan`). Every check exists because a planner does this:

| Failure | Check |
|---|---|
| invents a tool | tool must be in the registry; error names the legal set |
| invents / mistypes an argument | shallow type-check against the tool's param spec |
| references a step that does not exist | every `dependsOn` must resolve to a step id |
| forgets to declare a dependency | `{{stepId}}` refs are parsed out of args and merged in |
| emits a cycle | DFS three-colour cycle detection |
| points `finalStep` at nothing | must be one of the step ids |
| emits an unbounded plan | hard step ceiling |
| leaves a step wired to nothing | reported as a warning, not fatal — a side effect can legitimately be a leaf |

A failed validation is not an error the user sees. The messages are written to be
*repairable*: they say what is wrong **and what is legal**, and go straight back
to the model. Bounded at two repairs, because a planner that cannot produce a
legal plan in three tries will not produce one in thirty.

### 2. Execute (`src/executor/`)

Dependency-ready scheduling, not level-by-level. A step starts the moment all of
its dependencies have *succeeded*, subject to a concurrency cap. The common shape
of an LLM workflow is a wide fan-out feeding a narrow synthesis; running that in
barriers wastes most of the wall clock.

**Reference resolution.** `{{s2}}` alone returns the referenced value with its
type intact — a number stays a number. Embedded in a larger string it
interpolates as text. If the referenced output is JSON-as-text, a path like
`{{s1.user.name}}` parses it and reaches in.

**Failure policy** splits by kind, which matters more than it looks:

- *Transient* (timeout, `ECONNRESET`, 429, 5xx) → retry with exponential backoff.
- *Semantic* (bad argument, wrong tool) → no retry. The identical call produces
  the identical wrong result; this case belongs to the replanner.
- *Mutating tools* → never retried, regardless. Retrying a side effect is how the
  same file gets written twice.

When a step fails, everything downstream is marked `skipped` rather than left
hanging, so the trace shows the blast radius.

### 3. Verify (`src/verifier/`)

The failure this exists for is the **confident wrong answer**: a step that
succeeds mechanically while answering the wrong question. Nothing throws, so an
unverified pipeline reports success and returns garbage.

A three-layer cascade, model consulted last:

1. **Structural** — empty, whitespace-only, error-shaped output.
2. **Type** — the expectation names a number and there are no digits.
3. **Semantic** — an LLM judge against the step's stated `expects`.

Ordering is the point. Layers 1–2 are deterministic, free, and cannot be talked
out of a correct verdict; they catch most bad outputs. Huang et al. (ICLR 2024)
is the reason layer 3 is last rather than first — intrinsic self-correction
without an external signal often makes things worse.

The judge returns a **confidence**, not just a boolean, because judges are biased
(Zheng et al., 2023). A low-confidence pass at step level still gets re-examined
at goal level instead of being taken at face value. An unparseable judge response
is treated as a low-confidence pass, never as a failure — the verifier
malfunctioning is not evidence that the work was wrong.

### 4. Replan (`src/replanner/`)

Three things separate this from "call the planner again":

**Evidence.** The failed step id, its tool, the actual error text and the
verifier's stated reason all go in. Without the specific reason, models re-emit
the same plan with cosmetic edits.

**Reuse.** Steps that succeeded keep their outputs. But a step is carried into
the repaired plan only if **id, tool and arguments all match** — matching on id
alone silently reuses a stale output for a step the replanner deliberately
changed, and the run then succeeds with the old answer. That is a bug that looks
exactly like success, which is the worst kind.

**A real budget.** After `maxReplans` the run terminates as an honest failure
carrying the last diagnosis. A repair that reproduces the previous plan
byte-for-byte is rejected outright, so the budget is not consumed by identical
attempts.

## Security boundary

Once tool output re-enters a prompt, untrusted text is adjacent to control flow.
The mitigations here are structural rather than prompt-based, because prompt-based
defences are themselves subject to injection:

- The model emits a plan, never an action. Actions come from a closed registry.
- Arithmetic is parsed with a shunting-yard evaluator, never `eval`. A sticky
  scanner is used deliberately: `String.match` silently *drops* unrecognised
  characters, so `process.exit(1)` would tokenise to `["(", "1", ")"]` and
  quietly evaluate to `1`. Unknown input must be an error, not a number.
- Filesystem tools are confined to a workspace root, with `../` traversal
  rejected rather than normalised away, and absolute paths refused.
- Network access is off by default in evals; `http_get` is fixture-backed.

## Observability

Every phase transition, tool call, retry and verdict is a timestamped trace
event. A run that only reports `success: false` is undebuggable; the traces in
the README are unedited output from `formatTrace`.

## Extending it

Add a tool:

```ts
registry.register({
  name: 'search_docs',
  description: 'Search the internal docs index and return the top passages.',
  costHint: 'cheap',
  parameters: { query: { type: 'string', description: 'natural-language query' } },
  async run(args, ctx) { /* ... */ },
});
```

It is now in the planner prompt, argument-checked at validation, and usable in
plans. Nothing else changes — which is the property the registry exists to give.

Swap the model: implement `LLMProvider` (two methods) and pass it to
`new Orchestrator(...)`. `MockProvider` and `OpenRouterProvider` are the two
reference implementations.
