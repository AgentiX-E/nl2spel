import {
  type LLMProvider,
  type LLMCapabilities,
  type LLMPrompt,
  type LLMGenerateOptions,
  type LLMResponse,
  type LLMStreamChunk,
  PromptBuilder,
} from '@agentix-e/nl2spel';
import { PROVIDER_PRESETS, type ProviderPreset } from './provider-presets.js';

interface ChatCompletionResponse {
  id?: string;
  object?: string;
  created?: number;
  model: string;
  choices?: Array<{
    index?: number;
    message?: {
      role?: string;
      content?: string | null;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  error?: {
    message?: string;
    type?: string;
    code?: string;
  };
}

export interface OpenAICompatibleConfig {
  /** Predefined provider name (openai/deepseek/glm/copilot/hunyuan/minimax/kimi) */
  provider?: string;

  /** Custom config (used when provider is empty or not found) */
  custom?: {
    name: string;
    baseURL: string;
    apiKey: string;
    model: string;
    maxContextTokens?: number;
  };

  /** API key (overrides preset default) */
  apiKey?: string;

  /** Model name (overrides preset default) */
  model?: string;

  /** Maximum context tokens (overrides preset default) */
  maxContextTokens?: number;

  /** Custom request headers */
  headers?: Record<string, string>;
}

function defaultPromptBuilder(): PromptBuilder {
  return new PromptBuilder();
}

/** A non-2xx response from the chat completions endpoint. */
class ProviderHttpError extends Error {
  public readonly status: number;

  constructor(status: number, detail: string) {
    super(`API error (${status}): ${detail}`);
    this.name = 'ProviderHttpError';
    this.status = status;
  }
}

/**
 * Whether a failed request is worth retrying: transport failures, timeouts,
 * rate limits and server errors are; a 401 or a malformed request is not, and
 * retrying it only delays the real error.
 */
function isRetryable(error: unknown): boolean {
  if (!(error instanceof ProviderHttpError)) return true;
  return error.status === 408 || error.status === 429 || error.status >= 500;
}

export class OpenAICompatibleProvider implements LLMProvider {
  public readonly name: string;
  public readonly capabilities: LLMCapabilities;

  private readonly baseURL: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly headers: Record<string, string>;
  private readonly _promptBuilder: PromptBuilder;

  constructor(config: OpenAICompatibleConfig, promptBuilder?: PromptBuilder) {
    let preset: ProviderPreset | null = null;

    if (config.provider && PROVIDER_PRESETS[config.provider]) {
      preset = PROVIDER_PRESETS[config.provider]!;
    }

    if (config.custom) {
      this.name = config.custom.name;
      this.baseURL = config.custom.baseURL;
      this.apiKey = config.custom.apiKey;
      this.model = config.custom.model;
      this.headers = {};
    } else if (preset) {
      this.name = preset.name;
      this.baseURL = preset.baseURL;
      this.apiKey = config.apiKey ?? '';
      this.model = config.model ?? preset.defaultModel;
      this.headers = { ...preset.headers };
    } else {
      throw new Error(
        'OpenAICompatibleProvider requires either a known "provider" name or a "custom" config',
      );
    }

    // Allow overriding apiKey and model via config
    if (config.apiKey) this.apiKey = config.apiKey;
    if (config.model) this.model = config.model;

    // Merge headers
    if (config.headers) {
      Object.assign(this.headers, config.headers);
    }

    this._promptBuilder = promptBuilder ?? defaultPromptBuilder();

    const maxTokens = config.maxContextTokens ?? preset?.maxContextTokens ?? 128000;
    const streaming = preset?.supportsStreaming ?? true;

    this.capabilities = {
      maxContextTokens: maxTokens,
      supportsGrammarConstraint: false,
      supportsStreaming: streaming,
      supportsStructuredOutput: preset?.supportsStructuredOutput ?? false,
      offlineAvailable: false,
    };
  }

  async isAvailable(): Promise<boolean> {
    return !!this.apiKey;
  }

  async generate(prompt: LLMPrompt, options?: LLMGenerateOptions): Promise<LLMResponse> {
    const startTime = Date.now();
    const model = options?.model ?? this.model;

    const messages = this.buildMessages(prompt);

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: options?.temperature ?? 0.1,
      max_tokens: options?.maxTokens ?? 512,
      top_p: options?.topP ?? 0.9,
    };

    if (options?.stopSequences) {
      body.stop = options.stopSequences;
    }

    const timeout = options?.timeout ?? 30000;
    const maxRetries = options?.maxRetries ?? 2;
    const retryDelayMs = options?.retryDelayMs ?? 1000;

    let retry = 0;
    for (;;) {
      try {
        const response = await this.fetchWithTimeout(
          `${this.baseURL}/chat/completions`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${this.apiKey}`,
              ...this.headers,
            },
            body: JSON.stringify(body),
          },
          timeout,
        );

        const { data, rawText } = await this.readResponseBody(response);

        if (!response.ok) {
          const detail = data?.error?.message ?? (rawText.trim() || `HTTP ${response.status}`);
          throw new ProviderHttpError(response.status, detail);
        }

        if (!data) {
          throw new Error(
            `Invalid JSON response (HTTP ${response.status}): ${rawText.slice(0, 200)}`,
          );
        }

        const choice = data.choices?.[0];

        return {
          text: choice?.message?.content?.trim() || '',
          model: data.model ?? model,
          usage: {
            promptTokens: data.usage?.prompt_tokens ?? 0,
            completionTokens: data.usage?.completion_tokens ?? 0,
            totalTokens: data.usage?.total_tokens ?? 0,
          },
          latencyMs: Date.now() - startTime,
          finishReason: (choice?.finish_reason ?? 'stop') as LLMResponse['finishReason'],
          providerName: this.name,
        };
      } catch (err) {
        const sanitized = this.sanitizeError(err);
        if (!isRetryable(err) || retry >= maxRetries) throw sanitized;
        retry += 1;
        await new Promise((r) => setTimeout(r, retryDelayMs * retry));
      }
    }
  }

  async *generateStream(
    prompt: LLMPrompt,
    options?: LLMGenerateOptions,
  ): AsyncIterable<LLMStreamChunk> {
    const model = options?.model ?? this.model;
    const messages = this.buildMessages(prompt);

    const body: Record<string, unknown> = {
      model,
      messages,
      temperature: options?.temperature ?? 0.1,
      max_tokens: options?.maxTokens ?? 512,
      top_p: options?.topP ?? 0.9,
      stream: true,
    };

    if (options?.stopSequences) {
      body.stop = options.stopSequences;
    }

    const timeout = options?.timeout ?? 30000;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      let response: Response;
      try {
        response = await fetch(`${this.baseURL}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.apiKey}`,
            ...this.headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        if (controller.signal.aborted) {
          throw new Error(`Request timed out after ${timeout}ms`);
        }
        throw error;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let detail = text.trim();
        try {
          const parsed = JSON.parse(text) as ChatCompletionResponse;
          detail = parsed.error?.message ?? detail;
        } catch {
          // Non-JSON error body: keep the raw text.
        }
        throw new ProviderHttpError(response.status, detail || `HTTP ${response.status}`);
      }

      reader = response.body?.getReader();
      if (!reader) throw new Error('No response body');

      const decoder = new TextDecoder();
      let accumulated = '';
      let buffer = '';

      const consumeLine = (line: string): LLMStreamChunk | 'done' | null => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return null;
        const data = trimmed.slice(5).trim();
        if (data === '[DONE]') return 'done';
        try {
          const parsed = JSON.parse(data) as {
            choices?: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
            error?: { message?: string };
          };
          if (parsed.error) {
            throw new Error(`API stream error: ${parsed.error.message ?? 'unknown'}`);
          }
          const delta = parsed.choices?.[0]?.delta?.content ?? '';
          accumulated += delta;
          return {
            delta,
            accumulated,
            done: false,
            finishReason: parsed.choices?.[0]?.finish_reason ?? undefined,
          };
        } catch (err) {
          if (err instanceof SyntaxError) {
            // A malformed data line is skipped rather than aborting a stream.
            return null;
          }
          throw err;
        }
      };

      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        let newlineIndex = buffer.indexOf('\n');
        while (newlineIndex !== -1) {
          const line = buffer.slice(0, newlineIndex);
          buffer = buffer.slice(newlineIndex + 1);
          const chunk = consumeLine(line);
          if (chunk === 'done') {
            yield { delta: '', accumulated, done: true, finishReason: 'stop' };
            return;
          }
          if (chunk) yield chunk;
          newlineIndex = buffer.indexOf('\n');
        }
      }

      // Flush the final line when the stream does not end with a newline.
      buffer += decoder.decode();
      if (buffer.trim()) {
        const chunk = consumeLine(buffer);
        if (chunk === 'done') {
          yield { delta: '', accumulated, done: true, finishReason: 'stop' };
          return;
        }
        if (chunk) yield chunk;
      }

      yield { delta: '', accumulated, done: true, finishReason: 'stop' };
    } catch (error) {
      throw this.sanitizeError(error);
    } finally {
      clearTimeout(timeoutId);
      reader?.releaseLock();
    }
  }

  /**
   * Build the chat messages, folding few-shot examples into the user turn
   * unless the prompt already embeds its own.
   */
  private buildMessages(prompt: LLMPrompt): Array<{ role: string; content: string }> {
    const messages = [
      { role: 'system', content: prompt.system },
      { role: 'user', content: prompt.user },
    ];

    if (prompt.examples.length > 0 && !prompt.user.includes('Few-Shot')) {
      const exampleText = prompt.examples.map((e) => `NL: ${e.nl}\nSpEL: ${e.spel}`).join('\n\n');
      messages.push({
        role: 'user',
        content: `Examples:\n${exampleText}\n\nInput: ${prompt.user}`,
      });
    }

    return messages;
  }

  /**
   * Read a response body without assuming it is JSON.
   *
   * The error path is the reason: an API gateway that answers 502 with HTML has
   * no JSON body, and calling `response.json()` first made that case throw a
   * parse error that hid the real status. Both a text and a json accessor are
   * accepted because test doubles and polyfilled responses may offer only one.
   */
  private async readResponseBody(
    response: Response,
  ): Promise<{ data: ChatCompletionResponse | null; rawText: string }> {
    if (typeof response.text === 'function') {
      let rawText = '';
      try {
        rawText = await response.text();
      } catch {
        return { data: null, rawText: '' };
      }
      let data: ChatCompletionResponse | null = null;
      if (rawText) {
        try {
          data = JSON.parse(rawText) as ChatCompletionResponse;
        } catch {
          data = null;
        }
      }
      return { data, rawText };
    }

    if (typeof response.json === 'function') {
      try {
        const data = (await response.json()) as ChatCompletionResponse;
        return { data, rawText: data ? JSON.stringify(data) : '' };
      } catch {
        return { data: null, rawText: '' };
      }
    }

    return { data: null, rawText: '' };
  }

  /**
   * Set the PromptBuilder (convenient for injecting mocks in tests)
   */
  setPromptBuilder(builder: PromptBuilder): void {
    (this as any)._promptBuilder = builder;
  }

  /**
   * Get the PromptBuilder
   */
  getPromptBuilder(): PromptBuilder {
    return this._promptBuilder;
  }

  /**
   * Hide the configured credential if a backend or transport error echoes it.
   */
  private redact(message: string): string {
    if (!this.apiKey) return message;
    return message.split(this.apiKey).join('[REDACTED]');
  }

  /**
   * Normalise a rejection into an Error without the configured credential.
   *
   * Mutating the original Error keeps its class and status (`ProviderHttpError`,
   * `AbortError`) intact, so callers can still classify the failure.
   */
  private sanitizeError(error: unknown): Error {
    if (error instanceof Error) {
      const message = this.redact(error.message);
      if (message !== error.message) error.message = message;
      return error;
    }
    return new Error(this.redact(String(error)));
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        ...init,
        signal: controller.signal,
      });
      return response;
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}
