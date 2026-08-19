import type { LLMMessage, LLMOptions, LLMProvider, LLMResponse } from '../types.ts';

// There is no `process` in a browser tab, and touching it unguarded would throw
// at module load -- before anyone had a chance to pass a key in explicitly.
const env = (key: string): string =>
  (typeof process !== 'undefined' ? process.env?.[key] : undefined) ?? '';

// The real model backend, through OpenRouter.
//
// OpenRouter gives one API for lots of different models, so I can run the same
// eval suite against several of them by changing one env var, instead of
// tuning everything around a single vendor.
export class OpenRouterProvider implements LLMProvider {
  readonly name: string;

  private readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    model = env('OPENROUTER_MODEL') || 'anthropic/claude-sonnet-4.5',
    apiKey = env('OPENROUTER_API_KEY'),
    baseUrl = 'https://openrouter.ai/api/v1',
  ) {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    if (!this.apiKey) {
      throw new Error('no OpenRouter API key (set OPENROUTER_API_KEY, or pass one in)');
    }
    this.name = `openrouter:${this.model}`;
  }

  async complete(messages: LLMMessage[], opts: LLMOptions = {}): Promise<LLMResponse> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: this.model,
        messages,
        // temperature 0 by default. Planning isn't creative writing, and if a
        // run fails I want to be able to reproduce it instead of just retrying
        // and hoping for a different result.
        temperature: opts.temperature ?? 0,
        max_tokens: opts.maxTokens ?? 2048,
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
      signal: opts.signal,
    });

    if (!res.ok) {
      throw new Error(`openrouter ${res.status}: ${(await res.text()).slice(0, 300)}`);
    }

    const body = (await res.json()) as {
      choices?: { message?: { content?: string } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = body.choices?.[0]?.message?.content;
    if (typeof text !== 'string') throw new Error('openrouter: empty completion');

    return {
      text,
      promptTokens: body.usage?.prompt_tokens ?? 0,
      completionTokens: body.usage?.completion_tokens ?? 0,
    };
  }
}
