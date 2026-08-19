# How it works

The assumption behind the whole design: **an LLM is an unreliable part inside an
otherwise normal program.** So it gets one job — produce a plan — and everything
it touches gets checked.

Papers this builds on are in [`RELATED_WORK.md`](RELATED_WORK.md).

## Stage 1: Plan (`src/planner/`)

The model gets the goal plus the list of tools, and returns a JSON plan. It
never gets the ability to run anything.

Two things happen to that reply before anyone else sees it.

### Getting the JSON out

Models wrap JSON in ```` ```json ```` fences, put "Sure, here you go!" in front
of it, or add a sentence at the end — even when the prompt says JSON only. So
`extractJSON` counts braces to find the first complete object, and skips over
anything inside a string (otherwise a `}` in a text value ends the object early).

### Validating it

`validatePlan` checks all of this. Every item is something a model actually did
to me while I was building this:

| What the model does wrong | What we check |
|---|---|
| invents a tool | must be in the registry; error lists the real ones |
| invents or mistypes an argument | checked against the tool's parameter spec |
| references a step that isn't there | every `dependsOn` must be a real step id |
| forgets to declare a dependency | `{{s1}}` in args adds `s1` automatically |
| makes a loop | DFS cycle detection |
| points `finalStep` at nothing | must be one of the step ids |
| returns a 40-step plan | hard limit on step count |
| leaves a step connected to nothing | warning only — a file write can legitimately be a dead end |

If validation fails, the user never sees an error. The error messages are
written so the *model* can act on them — they say what's wrong and what's
allowed — and get sent straight back. Capped at 2 repairs; a model that can't
produce a valid plan in 3 tries won't do it in 30.

## Stage 2: Execute (`src/executor/`)

A step starts as soon as all the steps it depends on have succeeded, up to a
concurrency limit. It does not wait for a whole "level" of the graph to finish.

That matters because the normal shape of one of these workflows is "fetch five
things, then combine them". Running those five one at a time wastes most of the
wall clock for no reason.

### Passing data between steps

`{{s2}}` on its own returns the actual value with its type intact — a number
stays a number. `total is {{s2}}` turns it into text. Without that distinction
every number would silently become `"42"` and the next step would break.

If a step returned JSON as a string, `{{s1.user.name}}` parses it and reaches
inside.

### When something fails

- **Temporary** (timeout, `ECONNRESET`, 429, 5xx) → retry with a growing delay.
- **Real** (wrong argument, wrong tool) → no retry. The same call gives the same
  wrong result. That's the replanner's job, not the executor's.
- **Anything marked `mutating`** → never retried, no matter what. Retrying
  something that writes a file can write it twice.

If a step fails, everything downstream of it is marked `skipped` rather than
left hanging, so the log shows how far the damage spread.

## Stage 3: Verify (`src/verifier/`)

This exists for one specific failure: **the step worked and the answer is still
wrong.** Nothing throws, so without a check the run reports success and hands
back garbage.

Three layers, cheapest first:

1. **Structural** — empty, whitespace, or an error message.
2. **Type** — the expectation mentions a number and there are no digits.
3. **LLM judge** — ask a model whether the output matches what was expected.

The order is deliberate. Layers 1 and 2 are free, deterministic, and can't be
argued out of a correct verdict, and they catch most bad outputs. The model
check goes last because it's both the slowest and the least trustworthy —
Huang et al. (ICLR 2024) showed that asking a model to check itself with no
outside signal often makes things *worse*.

The judge returns a confidence number, not just true/false, because judges are
biased (Zheng et al., 2023). A low-confidence pass on a step still gets looked
at again when the final answer is checked.

If the judge's reply can't be parsed, that counts as a low-confidence **pass**,
never a failure. The verifier breaking is not evidence that the work was wrong.

## Stage 4: Replan (`src/replanner/`)

Three things make this different from just calling the planner again.

**It sends the evidence.** The step that broke, the actual error text, and what
the verifier said. Tell a model only "that didn't work" and it usually returns
the same plan with cosmetic edits.

**It keeps what worked.** But a finished step is only reused if the new plan
asks for the exact same call — same id, same tool, same args. Checking just the
id would mean that if the replanner deliberately changed a step's arguments,
we'd hand back the old output and the run would "succeed" with a stale answer.
That bug looks identical to success, which makes it the worst one to have.

**There's a real limit.** After `maxReplans` the run stops and reports failure
with the last diagnosis. And a "fix" that's byte-for-byte identical to the
broken plan is rejected immediately, so the budget isn't spent re-running the
same failing steps.

## Security

Once tool output goes back into a prompt, untrusted text is sitting next to
control flow. The defences here are structural rather than prompt-based,
because prompt-based defences can themselves be injected:

- The model returns a plan, never an action. Actions only come from the registry.
- Maths is parsed, never `eval`-ed. Note the tokeniser uses a sticky (`/y`)
  regex, because `String.match` silently *drops* characters it doesn't
  recognise — `process.exit(1)` tokenised to `["(", "1", ")"]` and returned `1`
  before I caught it.
- File tools are locked to one folder, and `../` is rejected rather than
  normalised away. Absolute paths are refused.
- Network is off by default in evals; `http_get` reads from fixtures instead.

## The run log

Every stage change, tool call, retry and verdict is recorded with a timestamp.
A run that only says `success: false` is impossible to debug. The traces in the
README are unedited output from `formatTrace`.

## Adding your own tool

```ts
registry.register({
  name: 'search_docs',
  description: 'Search the internal docs index and return the top passages.',
  costHint: 'cheap',
  parameters: { query: { type: 'string', description: 'natural-language query' } },
  async run(args, ctx) { /* ... */ },
});
```

That's it. It now appears in the planner prompt, its arguments get checked
during validation, and plans can use it. Nothing else changes — that's the
point of having a registry.

## Using a different model

Implement `LLMProvider` (two members) and pass it to `new Orchestrator(...)`.
`MockProvider` and `OpenRouterProvider` are both short enough to copy from.
