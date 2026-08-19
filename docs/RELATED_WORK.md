# Related work

What this repo takes from the literature, what it deliberately does differently,
and where each idea lives in the code.

## 1. Acting with tools

**ReAct: Synergizing Reasoning and Acting in Language Models.**
Yao, Zhao, Yu, Du, Shafran, Narasimhan, Cao. ICLR 2023. arXiv:2210.03629
Interleaves a thought, an action and an observation in one loop. It is the
baseline this project departs from: because the decision and the action happen
in the same step, the workflow only exists as chat history, so it cannot be
inspected before a side effect runs and independent work cannot be parallelised.
See the comparison table in the README.

**Toolformer: Language Models Can Teach Themselves to Use Tools.**
Schick et al. NeurIPS 2023. arXiv:2302.04761
Establishes tool invocation as a first-class model capability. This repo assumes
that capability and focuses on what sits around it: a typed registry
(`src/registry/toolRegistry.ts`) that renders the tool surface into the prompt
and type-checks every argument before a call is made.

**ToolLLM: Facilitating Large Language Models to Master 16000+ Real-world APIs.**
Qin et al. ICLR 2024. arXiv:2307.16789
Motivates argument-level validation at scale: as the tool surface grows, the
dominant failure stops being "wrong tool" and becomes "right tool, wrong
arguments". That is why `validateArgs` reports unknown/missing/mistyped
parameters as *repairable messages* rather than throwing at runtime.

## 2. Planning before acting

**Plan-and-Solve Prompting.** Wang et al. ACL 2023. arXiv:2305.04091
Separating "devise a plan" from "carry it out" measurably reduces reasoning
errors. `src/planner/planner.ts` is the plan phase; `src/executor/` is the solve
phase, and the two never run in the same call.

**LLM+P: Empowering LLMs with Optimal Planning Proficiency.**
Liu et al. 2023. arXiv:2304.11477
The model writes a plan in a formal representation and a separate, sound
component consumes it. This repo uses the same division of labour with a JSON
DAG instead of PDDL: the model emits data, the runtime decides what is legal
(`src/planner/schema.ts`).

**HuggingGPT / JARVIS: Solving AI Tasks with ChatGPT and its Friends.**
Shen et al. NeurIPS 2023. arXiv:2303.17580
Task planning → model selection → execution → response generation, with an
explicit dependency graph between subtasks. The direct ancestor of the plan DAG
and the `{{stepId}}` dependency mechanism in `resolveRefs`.

**LLMCompiler: An LLM Compiler for Parallel Function Calling.**
Kim et al. ICML 2024. arXiv:2312.04511
Shows the concrete win from planning as a DAG: independent calls execute
concurrently instead of serially. `src/executor/executor.ts` implements
dependency-ready scheduling under a concurrency cap for the same reason — a step
runs the moment its dependencies resolve, not when its "level" is reached.

**ADaPT: As-Needed Decomposition and Planning with Language Models.**
Prasad et al. NAACL 2024. arXiv:2311.05772
Argues for decomposing further only where execution actually fails, rather than
planning maximally up front. That is the philosophy behind bounded replanning:
repair the broken suffix, keep everything that already worked
(`carryOver` in `src/index.ts`).

**WorkflowLLM: Enhancing Workflow Orchestration Capability of LLMs.**
Fan et al. 2024. arXiv:2411.05451
Treats workflow orchestration itself as the capability under study, with control
flow as a first-class output. Nearest neighbour to this project's framing; the
difference is emphasis — that work improves the planner, this one hardens the
runtime the planner emits into.

## 3. Verification and self-correction

**Reflexion: Language Agents with Verbal Reinforcement Learning.**
Shinn et al. NeurIPS 2023. arXiv:2303.11366
Converts a failure signal into natural-language feedback for the next attempt.
`src/replanner/replanner.ts` follows this, with one deliberate constraint: the
feedback is *specific evidence* (the failed step id, the actual error text, the
verifier's stated reason), because a generic "that did not work" tends to
produce a cosmetically different but equally broken plan.

**Self-Refine: Iterative Refinement with Self-Feedback.**
Madaan et al. NeurIPS 2023. arXiv:2303.17651
Same loop shape, applied to output rather than plans. Also the source of this
repo's hard replan budget: refinement loops need a termination condition that is
not "the model says it is happy", so the budget is a counter, and an unchanged
repair is rejected outright.

**Large Language Models Cannot Self-Correct Reasoning Yet.**
Huang et al. ICLR 2024. arXiv:2310.01798
The important negative result. Intrinsic self-correction — asking a model to
re-check itself with no external signal — often makes answers *worse*. This is
why verification here is a cascade that consults a model **last**:
structural checks, then type checks, then a judge (`src/verifier/verifier.ts`).
The cheap deterministic layers catch most bad outputs and cannot be talked out
of a correct verdict.

**Judging LLM-as-a-Judge with MT-Bench and Chatbot Arena.**
Zheng et al. NeurIPS 2023 (Datasets & Benchmarks). arXiv:2306.05685
Documents judge biases — position, verbosity, self-enhancement — and motivates
carrying a *confidence* alongside the verdict rather than a bare boolean, and
re-examining low-confidence passes at goal level instead of accepting them.

**Self-Consistency Improves Chain of Thought Reasoning.**
Wang et al. ICLR 2023. arXiv:2203.11171
Sampling several times and taking the majority is the standard fix for judge
variance. Not implemented here — listed in the README's known limitations, since
the current judge is a single deterministic call.

## 4. Search over plans

**Tree of Thoughts: Deliberate Problem Solving with LLMs.**
Yao et al. NeurIPS 2023. arXiv:2305.10601

**Language Agent Tree Search (LATS).** Zhou et al. ICML 2024. arXiv:2310.04406

Both explore *many* candidate plans with value-guided search. This repo
deliberately does not: it commits to one validated plan and repairs it under a
bounded budget. Search buys accuracy on hard reasoning tasks at a large token
multiple, and for workflow orchestration — where most failures are mechanical
(wrong tool, wrong argument, broken data flow) rather than a hard search problem
— validation and targeted repair recover most of the benefit far more cheaply.
Recorded here as an explicit design trade-off, not an oversight.

## 5. Evaluating agents

**AgentBench: Evaluating LLMs as Agents.** Liu et al. ICLR 2024. arXiv:2308.03688

**GAIA: A Benchmark for General AI Assistants.** Mialon et al. ICLR 2024.
arXiv:2311.12983

**τ-bench: A Benchmark for Tool-Agent-User Interaction.** Yao et al. 2024.
arXiv:2406.12045
τ-bench's `pass^k` metric makes the point that motivated the split eval design
here: agentic runs are high-variance, so a single run is not a measurement. The
mock provider isolates *engine* behaviour deterministically, and `--repeat`
exists to expose *model* variance separately, instead of reporting one number
that silently mixes the two.

## 6. Safety of the execution boundary

**Prompt Injection attacks against LLM-integrated applications.**
Liu et al. 2023. arXiv:2306.05499
Once tool output re-enters a prompt, untrusted text becomes control flow. The
mitigation here is structural rather than prompt-based: the model emits a plan,
not an action; plans are validated against a closed tool set; arithmetic is
parsed rather than `eval`-ed; and filesystem access is sandboxed with traversal
rejected outright. See the `evalExpression` and sandbox tests in
`tests/unit.test.ts`.
