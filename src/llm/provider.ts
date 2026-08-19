import type { LLMMessage, LLMOptions, LLMProvider, LLMResponse } from '../types.ts';

/**
 * Wraps any provider with retry + usage accounting, so the orchestrator never
 * has to care which backend it is talking to.
 */
export class InstrumentedProvider implements LLMProvider {
  readonly name: string;
  promptTokens = 0;
  completionTokens = 0;
  calls = 0;

  private readonly inner: LLMProvider;
  private readonly maxRetries: number;

  constructor(inner: LLMProvider, maxRetries = 2) {
    this.inner = inner;
    this.maxRetries = maxRetries;
    this.name = inner.name;
  }

  async complete(messages: LLMMessage[], opts?: LLMOptions): Promise<LLMResponse> {
    let lastErr: unknown;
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
        // Exponential backoff. Deterministic (no jitter) so evals reproduce.
        await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
      }
    }
    throw lastErr;
  }

  usage() {
    return {
      promptTokens: this.promptTokens,
      completionTokens: this.completionTokens,
      calls: this.calls,
    };
  }
}

/**
 * Extracts the first balanced JSON object from a model response.
 *
 * Models fence JSON, prefix it with prose, or emit trailing commentary even
 * under a "JSON only" instruction. Brace-matching (string- and escape-aware)
 * is more reliable than a regex and much more reliable than trusting the model.
 */
export function extractJSON(text: string): unknown {
  const start = text.indexOf('{');
  if (start === -1) throw new SyntaxError('no JSON object found in response');

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return JSON.parse(text.slice(start, i + 1));
    }
  }
  throw new SyntaxError('unbalanced JSON object in response');
}
