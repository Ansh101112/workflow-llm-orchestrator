# workflow-llm-orchestrator

A plan → verify → replan runtime for LLM workflows. A goal goes in; a **validated
DAG** of tool calls comes out, executes with dependency-aware parallelism, gets
checked against stated expectations, and — when a check fails — is repaired with
the failure as evidence and the successful work preserved.

Zero runtime dependencies. Runs on Node 22.6+ with no build step and no API key.

```
                       ┌──────────────────────────────────────┐
   goal ──▶ PLANNER ──▶│ VALIDATE                             │
              ▲        │  unknown tool? bad args? cycle?      │
              │        │  dangling ref? too many steps?       │
              │        └───────────────┬──────────────────────┘
              │                        │ legal plan only
              │                        ▼
              │                    EXECUTOR ── dependency-ready scheduling,
              │                        │        bounded concurrency, retries
              │                        │        split transient vs semantic
              │                        ▼
              │                    VERIFIER ── structural → type → LLM judge
              │                        │
              │              pass ─────┴───── fail
              │               │                │
              │               ▼                │
              │            answer              │
              └──── REPLANNER ◀────────────────┘
                    evidence in, repaired plan out, bounded budget
```

## Why a plan DAG instead of a ReAct loop

A step-at-a-time agent decides and acts in the same breath. That has three
consequences this design avoids:

| | ReAct-style loop | Plan-then-execute (this) |
|---|---|---|
| When can you inspect the workflow? | never — it only exists as history | before any side effect runs |
| Independent work | serial by construction | runs concurrently |
| Failure blast radius | poisons one long transcript | localised to a node |
| Recovery | re-prompt and hope | targeted repair, completed steps kept |

The core rule: **the model proposes, the runtime disposes.** The LLM only ever
emits data. Every plan crosses a validator before execution and every result
crosses a verifier before it is believed.

## Run it

```bash
node src/cli.ts --trace "Sum the numbers in data.csv and write the total to out.txt"
```

Real output:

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

With a real model instead of the offline fixture:

```bash
cp .env.example .env      # set OPENROUTER_API_KEY
node src/cli.ts --provider openrouter --trace "<your goal>"
```

## The replan loop, actually running

The interesting case is the one where a step *succeeds* but answers the wrong
question — no exception is thrown, so nothing but verification can catch it.
This trace is real output from the suite's `replan-recovery` task, where the
planner is forced to pick a plausible-but-wrong tool on its first attempt:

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

## Evals

```bash
npm run eval                                  # deterministic, offline
npm run eval -- --provider openrouter --repeat 5   # real model, with variance
```

The two modes measure different things, and conflating them is the usual flaw in
agent benchmarks:

- **mock** — a scripted fixture, not a model. Measures *the engine*: dependency
  resolution, verification catching a wrong-tool plan, replan recovery, budget
  enforcement. Zero cost, zero variance, runs in CI on every push.
- **openrouter** — measures *the model*: first-attempt plan validity, step
  efficiency, replan rate, token cost. Use `--repeat` — a single agentic run is
  not a measurement.

Current engine suite (5 tasks, mock provider, committed CI gate at 100%):

```
task                     result steps replans caught   ms   tok(in/out)  calls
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

## What the runtime actually enforces

Each of these is a failure mode observed from real planners, and each has a test:

- **Hallucinated tools and arguments** — rejected at validation with a message
  naming what *is* legal, then fed back for repair (bounded at 2 retries).
- **Cycles and dangling references** — the plan must be a DAG over declared step
  ids; `{{stepId}}` references are parsed out of arguments and merged into
  `dependsOn`, so a planner that forgets to declare a dependency still gets the
  right execution order.
- **Type-preserving data flow** — `{{s2}}` alone yields the referenced value with
  its type intact; interpolated into text it stringifies. A number stays a
  number instead of silently becoming `"42"`.
- **Transient vs semantic failure** — timeouts and 5xx are retried with backoff;
  bad arguments are not, because the same wrong call produces the same wrong
  result. That case belongs to the replanner.
- **Mutating tools are never retried** — retrying a side effect is how you write
  the same file twice.
- **Unchanged "repairs" are rejected** — a replan that re-emits the previous plan
  byte-for-byte is refused, so the budget is not spent on identical attempts.
- **Stale-output reuse is prevented** — a completed step is carried into the
  repaired plan only if id, tool *and* arguments all match. Matching on id alone
  silently answers with a stale value, and the run reports success.
- **No `eval`** — planner-authored arithmetic goes through a shunting-yard
  parser. `process.exit(1)` is a parse error, not a number.
- **Sandboxed filesystem** — traversal is rejected, not normalised away.

## Layout

```
src/
  planner/     prompt, JSON rescue, plan schema + DAG validation
  executor/    dependency-ready scheduler, retry policy, {{ref}} resolution
  verifier/    structural → type → LLM-judge cascade
  replanner/   evidence-carrying repair with completed-work reuse
  registry/    tool catalogue, prompt rendering, argument type-checking
  tools/       calculator, aggregate, json_extract, http_get, file I/O, llm_generate
  llm/         provider interface, OpenRouter, deterministic mock fixture
  observability/  structured trace + run formatting
evals/         task suite + metrics harness
tests/         18 unit + end-to-end tests (node --test, no framework)
docs/ARCHITECTURE.md
```

## Known limitations

Stated so the scope is honest:

- No refusal path. If no tool fits the goal, the planner falls back to
  `llm_generate` rather than declining. Capability-gap detection is not built.
- The LLM judge is a single call with no self-consistency sampling; it inherits
  the usual judge biases.
- No persistence — a run lives in memory, so there is no resume after a crash.
- No streaming and no human-in-the-loop approval gate before mutating steps.
- Tool arguments are checked against a shallow type spec, not full JSON Schema.

## References

Full mapping from each paper to the code that implements or deliberately departs
from it is in [`docs/RELATED_WORK.md`](docs/RELATED_WORK.md).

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

**Verification and repair**
- Shinn et al., *Reflexion: Language Agents with Verbal Reinforcement Learning*, NeurIPS 2023 — arXiv:2303.11366
- Madaan et al., *Self-Refine: Iterative Refinement with Self-Feedback*, NeurIPS 2023 — arXiv:2303.17651
- Huang et al., *Large Language Models Cannot Self-Correct Reasoning Yet*, ICLR 2024 — arXiv:2310.01798
- Zheng et al., *Judging LLM-as-a-Judge*, NeurIPS 2023 D&B — arXiv:2306.05685

**Search over plans (considered, not adopted — see RELATED_WORK §4)**
- Yao et al., *Tree of Thoughts*, NeurIPS 2023 — arXiv:2305.10601
- Zhou et al., *Language Agent Tree Search*, ICML 2024 — arXiv:2310.04406

**Evaluation**
- Liu et al., *AgentBench*, ICLR 2024 — arXiv:2308.03688
- Mialon et al., *GAIA*, ICLR 2024 — arXiv:2311.12983
- Yao et al., *τ-bench*, 2024 — arXiv:2406.12045

**Execution-boundary safety**
- Liu et al., *Prompt Injection Attacks against LLM-integrated Applications*, 2023 — arXiv:2306.05499

## License

MIT
