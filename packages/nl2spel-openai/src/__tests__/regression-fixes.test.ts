import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenAICompatibleProvider } from '../openai-compatible-provider.js';
import type { LLMPrompt } from '@agentix-e/nl2spel';

function createProvider(): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider({ provider: 'deepseek', apiKey: 'sk-test' });
}

const PROMPT: LLMPrompt = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: null,
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('OpenAICompatibleProvider regression fixes', () => {
  it('reports the status for a non-JSON error body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: () => Promise.resolve('<html>Bad Gateway</html>'),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /API error \(502\): <html>Bad Gateway<\/html>/,
    );
  });

  it('surfaces a JSON error message on a non-ok response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":{"message":"model not found"}}'),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /API error \(400\): model not found/,
    );
  });

  it('does not retry a non-retryable client error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: () => Promise.resolve('{"error":{"message":"bad key"}}'),
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(createProvider().generate(PROMPT, { maxRetries: 2 })).rejects.toThrow(
      /API error \(401\): bad key/,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('rejects an invalid JSON success body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve('not json'),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /Invalid JSON response/,
    );
  });

  it('reassembles a stream line split across chunks', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"#or'),
        })
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'der"}}]}\ndata: {"choices":[{"delta":{"content":".x > 1"}}]}\n',
          ),
        })
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: [DONE]\n'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    const deltas: string[] = [];
    let lastAccumulated = '';
    for await (const chunk of createProvider().generateStream!(PROMPT)) {
      deltas.push(chunk.delta);
      lastAccumulated = chunk.accumulated;
    }
    expect(deltas.join('')).toBe('#order.x > 1');
    expect(lastAccumulated).toBe('#order.x > 1');
  });

  it('processes a trailing data line without a newline', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"last"}}]}'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    const deltas: string[] = [];
    let sawDone = false;
    for await (const chunk of createProvider().generateStream!(PROMPT)) {
      deltas.push(chunk.delta);
      if (chunk.done) sawDone = true;
    }
    expect(deltas.join('')).toBe('last');
    expect(sawDone).toBe(true);
  });

  it('falls back to the status when the error body cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: () => Promise.reject(new Error('body stream broke')),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /API error \(503\): HTTP 503/,
    );
  });

  it('falls back to an empty body when the json accessor rejects', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.reject(new Error('not json')),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /Invalid JSON response/,
    );
  });

  it('reports an invalid response when the body exposes no reader at all', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /Invalid JSON response/,
    );
  });

  it('keeps the raw body when the JSON error object carries no message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 400,
        text: () => Promise.resolve('{"error":{}}'),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /API error \(400\): \{"error":\{\}\}/,
    );
  });

  it('handles a null JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve(null),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /Invalid JSON response/,
    );
  });

  it('extracts a JSON error message from a failed stream response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: () => Promise.resolve('{"error":{"message":"quota exceeded"}}'),
      }),
    );

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow(/API error \(429\): quota exceeded/);
  });

  it('skips non-data lines and reports an error event without a message', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            ': keep-alive\ndata: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n',
          ),
        })
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: {"error":{}}\n'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow('API stream error: unknown');
  });

  it('completes when the final [DONE] marker has no trailing newline', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n'),
        })
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: [DONE]'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    // The last line has no newline, so it is only seen during the final flush.
    const deltas: string[] = [];
    let doneCount = 0;
    for await (const chunk of createProvider().generateStream!(PROMPT)) {
      deltas.push(chunk.delta);
      if (chunk.done) doneCount += 1;
    }
    expect(doneCount).toBe(1);
  });

  it('passes stop sequences to the streaming request', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: [DONE]\n'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } });
    vi.stubGlobal('fetch', fetchMock);

    for await (const _chunk of createProvider().generateStream!(PROMPT, {
      stopSequences: ['END'],
    })) {
      // drain
    }
    const body = JSON.parse(fetchMock.mock.calls[0]![1]!.body as string);
    expect(body.stop).toEqual(['END']);
    expect(body.stream).toBe(true);
  });

  it('aborts a streaming request that exceeds its timeout', async () => {
    let aborted = false;
    const fetchMock = vi.fn(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(new DOMException('This operation was aborted', 'AbortError'));
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT, { timeout: 20 })) {
        // drain
      }
    }).rejects.toThrow();
    expect(aborted).toBe(true);
  });

  it('reports the status when a failed stream response body rejects', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.reject(new Error('body stream broke')),
      }),
    );

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow(/API error \(500\): HTTP 500/);
  });

  it('throws when the stream reports an error event', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode('data: {"error":{"message":"stream broke"}}\n'),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow('API stream error: stream broke');
    expect(reader.releaseLock).toHaveBeenCalled();
  });

  it('uses the configured model when the response omits one', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        text: () =>
          Promise.resolve(
            JSON.stringify({
              choices: [{ message: { content: '#x > 0' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            }),
          ),
      }),
    );

    const response = await createProvider().generate(PROMPT, { maxRetries: 0 });
    expect(response.model).toBe('deepseek-chat');
    expect(response.text).toBe('#x > 0');
  });

  it('propagates a non-abort transport error from generate', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('socket hang up')));

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      'socket hang up',
    );
  });

  it('wraps a non-Error rejection from fetch', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue('upstream returned a string'));

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      'upstream returned a string',
    );
  });

  it('keeps error messages when no API key is configured', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('upstream down')));
    const provider = new OpenAICompatibleProvider({ provider: 'openai', apiKey: '' });

    await expect(provider.generate(PROMPT, { maxRetries: 0 })).rejects.toThrow('upstream down');
  });

  it('rejects a successful response with an empty body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        text: () => Promise.resolve(''),
      }),
    );

    await expect(createProvider().generate(PROMPT, { maxRetries: 0 })).rejects.toThrow(
      /Invalid JSON response \(HTTP 200\): $/,
    );
  });

  it('reports the raw body when a failed stream has no error message', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: () => Promise.resolve('{"error":{}}'),
      }),
    );

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow('API error (500): {"error":{}}');
  });

  it('yields a trailing data chunk that lacks a newline', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"#x > 0"},"finish_reason":null}]}',
          ),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    const chunks = [];
    for await (const chunk of createProvider().generateStream!(PROMPT)) {
      chunks.push(chunk);
    }
    expect(chunks).toEqual([
      { delta: '#x > 0', accumulated: '#x > 0', done: false, finishReason: undefined },
      { delta: '', accumulated: '#x > 0', done: true, finishReason: 'stop' },
    ]);
  });

  it('ignores a trailing non-data line that lacks a newline', async () => {
    const reader = {
      read: vi
        .fn()
        .mockResolvedValueOnce({
          done: false,
          value: new TextEncoder().encode(
            'data: {"choices":[{"delta":{"content":"#x"},"finish_reason":null}]}\n: keep-alive',
          ),
        })
        .mockResolvedValueOnce({ done: true, value: new Uint8Array() }),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, body: { getReader: () => reader } }),
    );

    const chunks = [];
    for await (const chunk of createProvider().generateStream!(PROMPT)) {
      chunks.push(chunk);
    }
    expect(chunks).toHaveLength(2);
    expect(chunks[1]).toEqual({
      delta: '',
      accumulated: '#x',
      done: true,
      finishReason: 'stop',
    });
  });

  it('propagates a non-abort transport error from a stream', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('stream socket reset')));

    await expect(async () => {
      for await (const _chunk of createProvider().generateStream!(PROMPT)) {
        // drain
      }
    }).rejects.toThrow('stream socket reset');
  });
});
