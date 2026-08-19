import type { LLMMessage, LLMOptions, LLMProvider, LLMResponse } from '../types.ts';

/**
 * A deterministic, offline stand-in for a model.
 *
 * This is a **fixture, not a model**. It exists so the orchestration engine --
 * plan validation, DAG execution, dependency resolution, verification, the
 * replan loop -- can be tested and benchmarked in CI with zero network, zero
 * cost and zero run-to-run variance. Planning *quality* is a property of the
 * real model and is measured separately by pointing the same harness at
 * OpenRouter (see `evals/run.ts --provider openrouter`).
 *
 * It answers three prompt kinds, keyed off markers the prompt builders emit:
 *   <<PLANNER>>    -> a plan DAG
 *   <<VERIFIER>>   -> a verdict
 *   <<REPLANNER>>  -> a repaired plan
 * plus free-form generation for the `llm_generate` tool.
 */
export interface MockScript {
  /** Exact-goal -> plan JSON. Takes precedence over the heuristics. */
  plans?: Record<string, unknown>;
  /**
   * Goals listed here get a deliberately broken plan on the first attempt, so
   * the replan path is exercised end to end rather than assumed to work.
   */
  breakFirstAttempt?: string[];
  /** Canned answers for `llm_generate`, keyed by substring of the prompt. */
  generations?: Record<string, string>;
}

export class MockProvider implements LLMProvider {
  readonly name = 'mock';
  private planAttempts = new Map<string, number>();

  private readonly script: MockScript;

  constructor(script: MockScript = {}) {
    this.script = script;
  }

  async complete(messages: LLMMessage[], _opts?: LLMOptions): Promise<LLMResponse> {
    const joined = messages.map((m) => m.content).join('\n');
    const last = messages[messages.length - 1]?.content ?? '';

    let text: string;
    if (joined.includes('<<PLANNER>>')) text = this.plan(last, false);
    else if (joined.includes('<<REPLANNER>>')) text = this.plan(last, true);
    else if (joined.includes('<<VERIFIER>>')) text = this.verify(last);
    else text = this.generate(last);

    return {
      text,
      // Rough char/4 estimate. Enough to compare runs; not a billing source.
      promptTokens: Math.ceil(joined.length / 4),
      completionTokens: Math.ceil(text.length / 4),
    };
  }

  private goalOf(prompt: string): string {
    const m = prompt.match(/GOAL:\s*(.+)/);
    return (m?.[1] ?? prompt).trim();
  }

  private plan(prompt: string, isReplan: boolean): string {
    const goal = this.goalOf(prompt);

    const scripted = this.script.plans?.[goal];
    if (scripted && !isReplan) return JSON.stringify(scripted);

    const n = (this.planAttempts.get(goal) ?? 0) + 1;
    this.planAttempts.set(goal, n);

    const shouldBreak =
      !isReplan && n === 1 && (this.script.breakFirstAttempt ?? []).includes(goal);

    return JSON.stringify(this.derivePlan(goal, shouldBreak));
  }

  /** Keyword routing. Crude on purpose -- a real model does this properly. */
  private derivePlan(goal: string, broken: boolean) {
    const g = goal.toLowerCase();
    const steps: unknown[] = [];
    let final = 's1';

    const num = (re: RegExp) => goal.match(re)?.[1];
    const url = num(/(https?:\/\/\S+)/);
    const file = num(/([\w.-]+\.(?:txt|csv|json|md))/);

    if (broken) {
      // A plausible-looking but wrong tool choice: exactly the failure mode
      // verification exists to catch.
      return {
        goal,
        steps: [
          { id: 's1', tool: 'string_transform', args: { text: goal, op: 'upper' }, dependsOn: [], expects: 'the answer to the goal' },
        ],
        finalStep: 's1',
      };
    }

    if (url) {
      steps.push({ id: 's1', tool: 'http_get', args: { url }, dependsOn: [], rationale: 'goal names a URL' });
      const field = num(/field\s+"?([\w.]+)"?/) ?? num(/the\s+"?([\w.]+)"?\s+field/);
      if (field) {
        steps.push({ id: 's2', tool: 'json_extract', args: { data: '{{s1}}', path: field }, dependsOn: ['s1'], expects: `the value of ${field}` });
        final = 's2';
      }
      // Word boundaries matter: "summarize" contains "sum" and must not route here.
    } else if (file && /\b(sum|total|average|mean|count)\b/.test(g)) {
      steps.push({ id: 's1', tool: 'read_file', args: { path: file }, dependsOn: [] });
      const op = /\b(average|mean)\b/.test(g) ? 'mean' : /\bcount\b/.test(g) ? 'count' : 'sum';
      steps.push({ id: 's2', tool: 'aggregate', args: { text: '{{s1}}', op }, dependsOn: ['s1'], expects: `the ${op} of the numbers` });
      final = 's2';
      if (/write|save/.test(g)) {
        const out = goal.match(/(?:to|into)\s+([\w.-]+\.\w+)/)?.[1] ?? 'out.txt';
        steps.push({ id: 's3', tool: 'write_file', args: { path: out, content: '{{s2}}' }, dependsOn: ['s2'], expects: 'confirmation the file was written' });
        final = 's3';
      }
    } else if (file) {
      steps.push({ id: 's1', tool: 'read_file', args: { path: file }, dependsOn: [] });
      steps.push({ id: 's2', tool: 'llm_generate', args: { prompt: `${goal}\n\nCONTENT:\n{{s1}}` }, dependsOn: ['s1'], expects: 'a direct answer to the goal' });
      final = 's2';
    } else if (/[\d)]\s*[-+*/%]|percent|% of|calculate|compute/.test(g)) {
      steps.push({ id: 's1', tool: 'calculator', args: { expression: toExpression(goal) }, dependsOn: [], expects: 'a numeric result' });
    } else {
      steps.push({ id: 's1', tool: 'llm_generate', args: { prompt: goal }, dependsOn: [], expects: 'a direct answer' });
    }

    return { goal, steps, finalStep: final };
  }

  private verify(prompt: string): string {
    const out = prompt.match(/OUTPUT:\s*([\s\S]*?)(?:\n[A-Z]+:|$)/)?.[1]?.trim() ?? '';
    const expects = prompt.match(/EXPECTATION:\s*(.+)/)?.[1]?.trim() ?? '';

    if (!out || out === 'undefined' || out === 'null') {
      return JSON.stringify({ passed: false, reason: 'empty output', confidence: 0.95 });
    }
    if (/^error/i.test(out)) {
      return JSON.stringify({ passed: false, reason: 'output is an error', confidence: 0.95 });
    }
    // Word boundaries again: "Summarize" must not read as a request for a sum.
    if (/\b(numeric|number|sum|total|mean|count)\b/i.test(expects) && !/-?\d/.test(out)) {
      return JSON.stringify({ passed: false, reason: 'expected a number, got none', confidence: 0.9 });
    }
    // The broken-plan fixture echoes the goal back in caps; catch that shape.
    if (out === out.toUpperCase() && out.length > 20 && /[A-Z]{4}/.test(out)) {
      return JSON.stringify({ passed: false, reason: 'output restates the goal instead of answering it', confidence: 0.8 });
    }
    return JSON.stringify({ passed: true, reason: 'output is non-empty and well-formed', confidence: 0.7 });
  }

  private generate(prompt: string): string {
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
}

/** Turns "17% of 4820" and similar phrasings into an arithmetic expression. */
function toExpression(goal: string): string {
  const pct = goal.match(/([\d.]+)\s*%\s*of\s*([\d.,]+)/i);
  if (pct) return `${pct[1]} / 100 * ${pct[2].replace(/,/g, '')}`;
  const expr = goal.match(/([-\d.()+*/%^\s]{3,})/)?.[1]?.trim();
  return expr && /\d/.test(expr) ? expr : '0';
}
