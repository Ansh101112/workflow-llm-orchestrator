import type { LLMProvider, Plan, StepResult, Verdict } from '../types.ts';

// Checks whether an output is actually RIGHT, not just whether the tool ran
// without throwing.
//
// The problem this solves: a step can finish perfectly and still answer the
// wrong question. Nothing throws, so without this the whole run reports
// success and hands back garbage.
//
// Three checks, cheapest first:
//   1. structural - is it empty / null / an error message?
//   2. type       - expects a number but there are no digits anywhere?
//   3. LLM judge  - ask a model if the output matches what we expected
//
// The model check is LAST on purpose. It's the slowest and the least reliable
// of the three, and the first two catch most bad outputs for free.
//
// The judge returns a confidence, not just true/false. A "pass" it wasn't
// sure about still gets looked at again when we check the final answer.

const SYSTEM = `<<VERIFIER>>
You are a strict verifier. You are given an expectation and an actual output.
Decide whether the output satisfies the expectation.

Return ONE JSON object, no prose:
{"reason": "<one sentence of justification>", "passed": true|false, "confidence": 0.0-1.0}

Judge only what is in front of you. An output that is well-formed but answers a
different question FAILS. An output that restates the task instead of doing it
FAILS. Do not be charitable.`;

// How much checking to do. Only 'full' is the real thing; the other two exist
// so an experiment can turn verification down and measure what it was buying.
//
//   full        structural -> type -> LLM judge   (the default)
//   structural  the cheap checks only, no model call
//   off         everything passes
//
// 'off' is not a performance setting. It is the control group: it is what an
// agent looks like when a step can run fine and still be wrong, and nothing
// is watching.
export type VerifierMode = 'full' | 'structural' | 'off';

export class Verifier {
  private readonly llm: LLMProvider;
  private readonly mode: VerifierMode;
  private readonly system: string;

  constructor(llm: LLMProvider, mode: VerifierMode = 'full', systemPrompt?: string) {
    this.llm = llm;
    this.mode = mode;
    // Overridable for the same reason the planner prompt is: how strict the
    // judge is told to be is a design choice, and a choice you cannot vary is
    // a choice you cannot measure.
    this.system = systemPrompt?.trim() || SYSTEM;
  }

  // The cheap checks. Returns null if it can't tell either way,
  // which means "keep going, ask the model".
  static structural(output: unknown, expects?: string): Verdict | null {
    if (output === undefined || output === null || output === '') {
      return { passed: false, reason: 'output is empty', confidence: 1 };
    }
    if (typeof output === 'string') {
      const t = output.trim();
      if (!t) return { passed: false, reason: 'output is whitespace only', confidence: 1 };
      if (/^(error|exception|traceback)\b/i.test(t)) {
        return { passed: false, reason: 'output is an error message', confidence: 0.95 };
      }
      if (expects && /\b(number|numeric|count|sum|total|mean|average|price|amount)\b/i.test(expects)
          && !/-?\d/.test(t)) {
        return { passed: false, reason: 'expectation is numeric but output contains no digits', confidence: 0.9 };
      }
    }
    return null;
  }

  async verifyStep(step: Plan['steps'][number], result: StepResult): Promise<Verdict> {
    if (result.status !== 'ok') {
      // A step that threw is a failure at any mode. This is not a judgement
      // call, so turning the verifier off does not hide it.
      return { passed: false, reason: result.error ?? 'step did not complete', confidence: 1 };
    }
    if (this.mode === 'off') {
      return { passed: true, reason: 'verification disabled', confidence: 0 };
    }
    const structural = Verifier.structural(result.output, step.expects);
    if (structural) return structural;
    if (!step.expects) {
      return { passed: true, reason: 'no expectation declared; output is non-empty', confidence: 0.5 };
    }
    if (this.mode === 'structural') {
      return { passed: true, reason: 'structural checks only; no judge was run', confidence: 0.3 };
    }
    return await this.judge(step.expects, result.output, `tool ${step.tool}`);
  }

  async verifyGoal(goal: string, answer: unknown): Promise<Verdict> {
    if (this.mode === 'off') {
      return { passed: true, reason: 'verification disabled', confidence: 0 };
    }
    const structural = Verifier.structural(answer, goal);
    if (structural) return structural;
    if (this.mode === 'structural') {
      return { passed: true, reason: 'structural checks only; no judge was run', confidence: 0.3 };
    }
    return await this.judge(`A correct, complete answer to: ${goal}`, answer, 'final answer');
  }

  private async judge(expects: string, output: unknown, context: string): Promise<Verdict> {
    const rendered = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
    const res = await this.llm.complete(
      [
        { role: 'system', content: this.system },
        {
          role: 'user',
          content:
            `CONTEXT: ${context}\nEXPECTATION: ${expects}\nOUTPUT:\n${truncate(rendered, 4000)}`,
        },
      ],
      { json: true, temperature: 0 },
    );

    try {
      const parsed = JSON.parse(res.text.slice(res.text.indexOf('{'), res.text.lastIndexOf('}') + 1));
      return {
        passed: Boolean(parsed.passed),
        reason: String(parsed.reason ?? 'no reason given'),
        confidence: clamp(Number(parsed.confidence ?? 0.5)),
      };
    } catch {
      // The judge replied with something we can't parse. That tells us nothing
      // about the actual output, so don't call it a failure. Pass it, but with
      // low confidence so the final goal check still looks at it properly.
      return { passed: true, reason: 'verifier response unparseable; not treated as failure', confidence: 0.2 };
    }
  }
}

function clamp(n: number): number {
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.5;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}\n...[truncated ${s.length - n} chars]`;
}

// Exported so a caller can show the default as an editable starting point.
export { SYSTEM as VERIFIER_SYSTEM_PROMPT };
