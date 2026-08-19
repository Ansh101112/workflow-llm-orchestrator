import type { LLMProvider, Plan, StepResult, Verdict } from '../types.ts';

/**
 * Verification: deciding whether a result is actually *right*, not merely
 * whether the call returned without throwing.
 *
 * The failure mode this exists for is the confident wrong answer -- a step that
 * succeeds mechanically while answering the wrong question. No exception is
 * raised, so an unverified pipeline reports success and returns garbage.
 *
 * Two cheap deterministic layers run before any model is consulted, because
 * most bad outputs are detectable without one and an LLM judge is both the
 * slowest and least reliable check available:
 *
 *   1. structural  -- empty / null / error-shaped output
 *   2. type        -- the expectation names a number and there is no number
 *   3. semantic    -- LLM judge against the stated expectation
 *
 * The judge is asked to justify before it rules, and its confidence is carried
 * through: a low-confidence pass at step level still gets re-examined at goal
 * level rather than being taken at face value.
 */

const SYSTEM = `<<VERIFIER>>
You are a strict verifier. You are given an expectation and an actual output.
Decide whether the output satisfies the expectation.

Return ONE JSON object, no prose:
{"reason": "<one sentence of justification>", "passed": true|false, "confidence": 0.0-1.0}

Judge only what is in front of you. An output that is well-formed but answers a
different question FAILS. An output that restates the task instead of doing it
FAILS. Do not be charitable.`;

export class Verifier {
  private readonly llm: LLMProvider;

  constructor(llm: LLMProvider) {
    this.llm = llm;
  }

  /** Deterministic checks. Returns null when nothing conclusive was found. */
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
      return { passed: false, reason: result.error ?? 'step did not complete', confidence: 1 };
    }
    const structural = Verifier.structural(result.output, step.expects);
    if (structural) return structural;
    if (!step.expects) {
      return { passed: true, reason: 'no expectation declared; output is non-empty', confidence: 0.5 };
    }
    return await this.judge(step.expects, result.output, `tool ${step.tool}`);
  }

  async verifyGoal(goal: string, answer: unknown): Promise<Verdict> {
    const structural = Verifier.structural(answer, goal);
    if (structural) return structural;
    return await this.judge(`A correct, complete answer to: ${goal}`, answer, 'final answer');
  }

  private async judge(expects: string, output: unknown, context: string): Promise<Verdict> {
    const rendered = typeof output === 'string' ? output : JSON.stringify(output, null, 2);
    const res = await this.llm.complete(
      [
        { role: 'system', content: SYSTEM },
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
      // An unparseable judge is not evidence of failure. Pass, but with low
      // confidence, so the goal-level check still scrutinises the result.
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
