# workflow-llm-orchestrator

**[Open the live harness →](https://ansh101112.github.io/workflow-llm-orchestrator/)**
Build your own configuration of the orchestrator, run the eval suite against it,
and inspect every plan, step, verdict and trace event. No signup, no backend.

You give it a goal in plain English. It asks an LLM for a **plan**, checks that
plan is actually valid, runs the steps (in parallel where it can), verifies the
results, and if something is wrong it fixes the plan and retries — keeping
whatever already worked.

No runtime dependencies. Runs on Node 22.6+ with no build step and no API key
(there's an offline mock model for testing).

```
                       ┌──────────────────────────────────────┐
   goal ──▶ PLANNER ──▶│ VALIDATE                             │
              ▲        │  tool that doesn't exist? bad args?  │
              │        │  loop in the dependencies? too big?  │
              │        └───────────────┬──────────────────────┘
              │                        │ only valid plans get through
              │                        ▼
              │                    EXECUTOR ── runs a step as soon as its
              │                        │        dependencies are done
              │                        ▼
              │                    VERIFIER ── cheap checks first, model last
              │                        │
              │              pass ─────┴───── fail
              │               │                │
              │               ▼                │
              │            answer              │
              └──── REPLANNER ◀────────────────┘
                    gets the actual error, sends back a fixed plan
```

The rule the whole design follows: **the LLM only returns data, never actions.**
It hands back a plan. The runtime decides whether that plan is legal and what
actually runs.

## The live harness

[**ansh101112.github.io/workflow-llm-orchestrator**](https://ansh101112.github.io/workflow-llm-orchestrator/)

Assemble your own configuration of the orchestrator in the browser — pick which
tools exist, set the replan budget, turn the verifier down, rewrite the planner
prompt — press **Run the harness**, and the engine runs the same eval suite CI
runs.

There is no server. The planner, the plan validator, the DAG executor, the
verifier, the replanner and the eval harness are 38 kB of dependency-free
JavaScript running in the tab. It is not a scaled-down copy for demo purposes:
`web/browser.ts` imports the same `evals/harness.ts` the CLI does and hands it a
`MemoryWorkspace` instead of a directory. That is the entire difference.

Press run and you watch it happen: the plan graph draws itself, each node lights
up as that step executes, an edge flows when data passes between steps, a node
turns red the moment the verifier rejects it, and anything stuck behind a failed
dependency greys out instead of silently vanishing. On a replan the graph swaps
to the corrected plan and keeps going.

Every frame is a trace event the run actually emitted. The run itself finishes
in milliseconds — the pacing exists so it can be watched, and the panel says so.

Afterwards you can open any task and see:

- the **plan graph** for every attempt, including the one that got thrown away
- every **step**: arguments as planned, actual output, timing, retries, and what
  the verifier said about it
- the full **trace**, every event with its timestamp
- the **workspace** afterwards, so a step that claims it wrote a file has to
  prove it

### Testing your own workflow, not mine

The five shipped tasks measure this engine. To measure yours:

- **Swap any of the three prompts.** A run makes three kinds of LLM call —
  planner, verifier, replanner — and each takes its own instructions. All three
  are editable. This is where a wrapper's actual behaviour lives.
- **Bring your own tasks.** Give a goal and how a correct answer is recognised
  (a number within a tolerance, an exact string, a regex, or just non-empty),
  plus optionally a file the run must have written. Grading is a deterministic
  check, never a model — an eval that grades itself with an LLM is measuring the
  grader as much as the system.
- **Bring your own files.** Anything you add is seeded into the sandbox before
  every task, so your goals have something real to read.
- **Restrict the toolbox.** The planner is shown exactly the tools you leave
  enabled and nothing else, so you can find out what it does when the obvious
  tool is missing.

Configurations save to your browser and get a share link that reproduces the
exact run, because under the mock provider the suite is deterministic — the same
configuration scores the same on anyone's machine.

To run it locally:

```bash
npm run dev      # builds, watches, serves on http://localhost:3000
```

## Why plan first instead of step-by-step

The common way to build an agent is a ReAct loop — think, act, look at the
result, repeat. That works, but it has three problems this design avoids:

| | ReAct loop | Plan first (this) |
|---|---|---|
| Can you see the workflow before it runs? | No, it only exists as chat history | Yes, the whole plan is checked first |
| Steps that don't depend on each other | Run one after another | Run at the same time |
| When a step fails | One long broken conversation | Only that step is affected |
| Fixing it | Re-prompt and hope | Fix the specific step, keep the rest |

## Try it

```bash
node src/cli.ts --trace "Sum the numbers in data.csv and write the total to out.txt"
```

Actual output:

```
     0ms   [plan    ] planning: Sum the numbers in data.csv and write the total to out.txt
     2ms   [plan    ] plan accepted: 3 steps (1 attempt)
     2ms   [execute ] -> s1 read_file
     4ms   [execute ] -> s2 aggregate
     5ms   [execute ] -> s3 write_file
     5ms   [verify  ] verifying steps
     6ms   [verify  ] goal verdict: pass -- output is non-empty and well-formed
     6ms   [finish  ] goal satisfied

outcome   : SUCCESS
answer    : wrote 2 bytes to out.txt
steps:
  [ok  ] s1   read_file            2ms  item,qty widget,12 gadget,7 ...
  [ok  ] s2   aggregate            0ms  46
  [ok  ] s3   write_file           1ms  wrote 2 bytes to out.txt
```

With a real model instead of the built-in fake one:

```bash
cp .env.example .env      # put your OPENROUTER_API_KEY in it
node src/cli.ts --provider openrouter --trace "<your goal>"
```

## The interesting case: a step that succeeds but is wrong

This is the failure the verifier exists for. The step runs fine, throws no
error, returns something — and it's the wrong answer. Nothing except an actual
check can catch that.

Real output from the `replan-recovery` test, where the planner is forced to pick
a wrong-but-plausible tool on its first try:

```
     2ms   [execute ] -> s1 string_transform
     3ms ! [verify  ] step s1 failed verification: output restates the goal instead of answering it
     3ms ! [replan  ] replan 1/2
    13ms   [replan  ] new plan: 2 steps, reusing 0 completed
    13ms   [execute ] -> s1 read_file
    15ms   [execute ] -> s2 aggregate
    15ms   [verify  ] goal verdict: pass
    15ms   [finish  ] goal satisfied

answer: 11.5 | replans: 1 | success: true
```

## Tests and evals

```bash
npm test                                            # 41 tests
npm run eval                                        # offline, same result every time
npm run eval -- --list                              # the shipped configurations
npm run eval -- --variant no-verifier               # run one of them
npm run eval -- --provider openrouter --repeat 5    # real model, run 5x for variance
```

The two eval modes measure different things, and mixing them up is the usual
mistake in agent benchmarks:

- **mock** — a scripted fake model, not a real one. Tests the *engine*:
  dependency resolution, the verifier catching a wrong plan, replanning
  recovering, the budget being respected. Free, offline, identical every run,
  so CI can gate on it.
- **openrouter** — tests the *model*: how often its first plan is valid, how
  many steps it uses, how often it needs a replan, token cost. Use `--repeat`,
  because one agent run tells you almost nothing.

Reference configuration (CI fails if this drops below 100%):

```
task                     result steps replans caught   ms   tok(in/out)  calls
------------------------------------------------------------------------------
arith-percent            PASS       1       0      0     4    935/84        3
http-json-path           PASS       2       0      0     1    954/126       3
file-aggregate-write     PASS       3       0      0     4   1094/168       4
file-summarize           PASS       2       0      0     3    989/127       4
replan-recovery          PASS       2       1      1    16   1740/197       5
------------------------------------------------------------------------------
task success rate  : 5/5 (100.0%)     replan rate   : 0.20 per task
plan validity      : 5/5              verifier hits : 1
mean steps/task    : 2.00             llm calls/task: 3.8
```

## What each stage is actually worth

Every claim above is arguable until you turn the thing off and rerun. Six
configurations ship with the repo, each changing exactly one part of the
pipeline. These are measured numbers, not estimates — `npm run eval -- --variant <id>`
reproduces any row, and the website runs them on demand.

| configuration | passed | replans | caught | llm calls/task | tokens/task |
|---|---|---|---|---|---|
| `reference` — everything on | **5/5** | 0.20 | 1 | 3.8 | 1282 |
| `structural-only` — free checks, no judge | **5/5** | 0.20 | 1 | **1.4** | 894 |
| `serial` — concurrency 1 | **5/5** | 0.20 | 1 | 3.8 | 1282 |
| `no-replan` — detects, cannot repair | 4/5 | 0.00 | 1 | 3.2 | 1074 |
| `no-verifier` — nothing is checked | 4/5 | 0.00 | 0 | 1.2 | 748 |
| `single-step` — no decomposition | 2/5 | 0.20 | 1 | 4.2 | 1772 |

Reading it:

- **`no-verifier` fails the way that should worry you.** It doesn't crash. The
  run reports `success: true` and returns
  `"WHAT IS THE AVERAGE OF THE NUMBERS IN DATA.CSV"` as the answer. Only the
  external grader notices. That is the entire argument for the verifier stage,
  and it is one row down from the configuration that gets it right.
- **`no-replan` fails the way you'd want to fail.** Same score, completely
  different failure: it *catches* the bad plan and then can't do anything about
  it. Detection and repair are separate stages and the numbers separate them.
- **`structural-only` is the uncomfortable one.** It matches the reference score
  at roughly a third of the LLM calls. The goal text says "average of the
  numbers", the wrong answer contains no digits, and the free type check catches
  it before the judge is ever asked. On *this* suite, the LLM judge earns
  nothing. That's a finding, not a bug — and it's exactly the kind of thing you
  only learn by measuring, which is why the harness exists.
- **`serial` is unchanged on correctness**, which is the half of the parallel-DAG
  claim that matters. The wall-time half doesn't show up under the mock
  provider, where a tool call costs microseconds and there's nothing to overlap.
  Run it against a real model to see that difference.

## Things it handles (each one has a test)

These are all real failure modes I hit while building it:

- **Made-up tools and arguments** — rejected before running, with an error that
  says what the valid options are, then sent back to the model to fix.
- **Loops and missing steps** — the plan has to be a proper DAG. If args contain
  `{{s1}}`, that dependency gets added automatically even when the model forgot
  to declare it.
- **Types surviving between steps** — `{{s2}}` on its own gives back the real
  value, so a number stays a number instead of turning into `"42"`.
- **Temporary vs real failures** — timeouts get retried, bad arguments don't.
  Retrying the same bad call just gets the same bad result.
- **Never retrying a write** — tools marked `mutating` get zero retries, or you
  write the same file twice.
- **Fake fixes** — if the replanner returns the same plan again, it's rejected
  instead of eating the retry budget.
- **Stale outputs** — a finished step is only reused if id, tool AND args all
  match. Matching on id alone means the run "succeeds" with an old answer,
  which is the worst kind of bug because it looks fine.
- **No `eval()`** — the calculator parses maths itself. `process.exit(1)` is a
  parse error, not a number. (It genuinely returned `1` before I fixed it.)
- **Sandboxed files** — `../` is rejected, not cleaned up and allowed.

## Files

```
src/
  planner/     builds the prompt, parses the JSON, validates the plan
  executor/    runs the DAG, retries, resolves {{step}} references
  verifier/    structural -> type -> LLM judge
  replanner/   fixes a plan using the actual error
  registry/    the tool list + argument checking
  tools/       calculator, aggregate, json_extract, http_get, files, llm_generate
               workspace.ts  the sandbox rules + an in-memory backing store
               nodeWorkspace.ts  the same interface over a real directory
  llm/         provider interface, OpenRouter, offline mock
  observability/  the run log
evals/
  suite.ts     the tasks, the fixtures, and how an answer is graded
  harness.ts   runs one task against one configuration -- the only place a task runs
  variants.ts  the six shipped configurations, and validation of untrusted ones
  run.ts       the command line front end
web/browser.ts the browser entry point: same harness, MemoryWorkspace instead of a directory
index.html     the site. no framework, no dependencies, one <script>
app.js         the UI: leaderboard, builder, live run theatre, plan graphs
styles.css
engine.js      the bundled engine (generated; CI fails if it drifts from source)
build.ts       bundles the engine for the browser; --serve to work on it
tests/         41 tests, plain node --test, no framework
docs/ARCHITECTURE.md    how each stage works and why
docs/RELATED_WORK.md    the papers this is based on
```

The website and CI call the same `runTask` in `evals/harness.ts`. That's
deliberate: a number on a project page that came from a second implementation is
a number that agrees with CI right up until it quietly stops.

The same reasoning produced `tools/workspace.ts`. The file tools need a
filesystem, and the browser hasn't got one — but writing a second `read_file`
for the browser would have meant a second copy of the `../` check, and two
copies of a sandbox rule eventually disagree. So the rules live in one place and
only the backing store changes: a directory under Node, a `Map` in the tab. The
test suite runs every behavioural test against both.

## Deploying

Pushing to `main` runs the tests, and only a green build gets published to
GitHub Pages — the site reports eval numbers, so shipping one whose evals didn't
pass would be publishing a lie.

The site lives at the repository root rather than in a subfolder. GitHub Pages
can be set to publish either a built artifact or the branch as-is, and this
layout serves correctly under both — a deployment that only works on one of two
settings breaks the first time somebody touches the setting. `engine.js` is
committed for the same reason (branch mode has no build step), and CI fails if
the committed bundle ever stops matching its source.

It's a static site with no backend, which also means no database and no
server-side API key. Configurations live in the visitor's browser, share links
carry the whole config in the URL fragment, and real-model runs need the visitor
to supply their own OpenRouter key — which goes straight from their browser to
OpenRouter and is never stored.

Outbound network access is off in the hosted build: `http_get` is served from
fixtures only, so a goal typed into the playground can't make it fetch arbitrary
URLs.

## What it doesn't do

- **No way to say "I can't do this."** If no tool fits, the planner falls back
  to just asking the model. Detecting a capability gap isn't built yet.
- The LLM judge is a single call with no self-consistency sampling, so it
  carries the usual judge biases.
- Nothing is saved to disk, so a crashed run can't be resumed.
- No streaming, and no human approval step before a tool writes something.
- Arguments are checked against a simple type spec, not full JSON Schema.
- The leaderboard has no shared backend — a configuration you build is yours and
  your share link's, not a global ranking.

## Papers

How each of these maps onto the code (including the ones I deliberately didn't
follow) is in [`docs/RELATED_WORK.md`](docs/RELATED_WORK.md).

**Acting and planning**
- Yao et al., *ReAct: Synergizing Reasoning and Acting in Language Models*, ICLR 2023 — arXiv:2210.03629
- Shen et al., *HuggingGPT: Solving AI Tasks with ChatGPT and its Friends*, NeurIPS 2023 — arXiv:2303.17580
- Kim et al., *An LLM Compiler for Parallel Function Calling*, ICML 2024 — arXiv:2312.04511
- Wang et al., *Plan-and-Solve Prompting*, ACL 2023 — arXiv:2305.04091
- Liu et al., *LLM+P: Empowering LLMs with Optimal Planning Proficiency*, 2023 — arXiv:2304.11477
- Prasad et al., *ADaPT: As-Needed Decomposition and Planning*, NAACL 2024 — arXiv:2311.05772
- Fan et al., *WorkflowLLM: Enhancing Workflow Orchestration Capability of LLMs*, 2024 — arXiv:2411.05451

**Tools**
- Schick et al., *Toolformer*, NeurIPS 2023 — arXiv:2302.04761
- Qin et al., *ToolLLM: Mastering 16000+ Real-world APIs*, ICLR 2024 — arXiv:2307.16789

**Verifying and fixing**
- Shinn et al., *Reflexion: Language Agents with Verbal Reinforcement Learning*, NeurIPS 2023 — arXiv:2303.11366
- Madaan et al., *Self-Refine: Iterative Refinement with Self-Feedback*, NeurIPS 2023 — arXiv:2303.17651
- Huang et al., *Large Language Models Cannot Self-Correct Reasoning Yet*, ICLR 2024 — arXiv:2310.01798
- Zheng et al., *Judging LLM-as-a-Judge*, NeurIPS 2023 D&B — arXiv:2306.05685

**Searching over plans (looked at, didn't use — see RELATED_WORK §4)**
- Yao et al., *Tree of Thoughts*, NeurIPS 2023 — arXiv:2305.10601
- Zhou et al., *Language Agent Tree Search*, ICML 2024 — arXiv:2310.04406

**Evaluating agents**
- Liu et al., *AgentBench*, ICLR 2024 — arXiv:2308.03688
- Mialon et al., *GAIA*, ICLR 2024 — arXiv:2311.12983
- Yao et al., *τ-bench*, 2024 — arXiv:2406.12045

**Safety**
- Liu et al., *Prompt Injection Attacks against LLM-integrated Applications*, 2023 — arXiv:2306.05499

## License

MIT
