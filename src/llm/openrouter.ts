import type { LLMMessage, LLMOptions, LLMProvider, LLMResponse } from '../types.ts';

/**
 * OpenRouter backend -- one HTTP surface in front of many model vendors, which
 * makes it easy to run the same eval suite across models and compare planning
 * quality rather than prompt-tuning against a single vendor.
 */
export class OpenRouterProvider implements LLMProvider {
  readonly name: string;

  private readonly model: string;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(
    model = process.env.OPENROUTER_MODEL ?? 'anthropic/claude-sonnet-4.5',
    apiKey = process.env.OPENROUTER_API_KEY ?? '',
    baseUrl = 'https://openrouter.ai/api/v1',
  ) {
    this.model = model;
    this.apiKey = apiKey;
    this.baseUrl = baseUrl;
    if (!this.apiKey) {
      throw new Error('OPENROUTER_API_KEY is not set (copy .env.example to .env)');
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
        // Planning is a structured task: temperature 0 by default so a failed
        // run is reproducible instead of "try again and hope".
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
