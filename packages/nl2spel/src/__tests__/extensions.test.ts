import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  ExtensionRunner,
  ExtensionSession,
  generateRequestId,
  isReservedTelemetryKey,
  isTelemetryValue,
  sanitizeTelemetry,
  resolveTelemetry,
  MAX_TELEMETRY_ATTRIBUTES,
  MAX_TELEMETRY_DIMENSIONS,
  MAX_TELEMETRY_STRING_LENGTH,
} from '../index.js';
import type {
  ExtensionConfig,
  ExtensionDiagnostic,
  GenerationEvent,
  LLMCallMiddleware,
  LLMResponse,
  LLMPrompt,
  LLMGenerateOptions,
  LLMProvider,
  LLMCapabilities,
  PromptEnricher,
  PromptEnrichmentContext,
  TelemetryContext,
} from '../index.js';
import { serializeError } from '../extensions/events.js';

const PROMPT: LLMPrompt = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: { name: 'order', type: 'Order', fields: {}, methods: {} },
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

const CAPABILITIES: LLMCapabilities = {
  maxContextTokens: 128000,
  supportsGrammarConstraint: false,
  supportsStreaming: false,
  supportsStructuredOutput: false,
  offlineAvailable: false,
};

function response(text: string, overrides: Partial<LLMResponse> = {}): LLMResponse {
  return {
    text,
    model: 'model-a',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    latencyMs: 12,
    finishReason: 'stop',
    providerName: 'fake',
    ...overrides,
  };
}

function provider(
  impl: (prompt: LLMPrompt, options?: LLMGenerateOptions) => Promise<LLMResponse>,
  name = 'fake',
): LLMProvider & { calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }> } {
  const calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }> = [];
  return {
    name,
    capabilities: CAPABILITIES,
    calls,
    generate: (prompt, options) => {
      calls.push({ prompt, options });
      return impl(prompt, options);
    },
    isAvailable: async () => true,
  };
}

function collectEvents(): { events: GenerationEvent[]; config: ExtensionConfig } {
  const events: GenerationEvent[] = [];
  return {
    events,
    config: {
      hooks: [
        {
          name: 'collector',
          onEvent: (event) => {
            events.push(event);
          },
        },
      ],
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('telemetry sanitisation', () => {
  it('recognises reserved keys only by exact name or namespace prefix', () => {
    expect(isReservedTelemetryKey('nl2spel.request_id')).toBe(true);
    expect(isReservedTelemetryKey('gen_ai.request.model')).toBe(true);
    expect(isReservedTelemetryKey('exception.message')).toBe(true);
    expect(isReservedTelemetryKey('error.type')).toBe(true);
    expect(isReservedTelemetryKey('tenant')).toBe(false);
    expect(isReservedTelemetryKey('error.types')).toBe(false);
    expect(isReservedTelemetryKey('gen_ai_extra')).toBe(false);
  });

  it('accepts only bounded scalar telemetry values', () => {
    expect(isTelemetryValue(true)).toBe(true);
    expect(isTelemetryValue(42)).toBe(true);
    expect(isTelemetryValue(0.5)).toBe(true);
    expect(isTelemetryValue('ok')).toBe(true);
    expect(isTelemetryValue('x'.repeat(MAX_TELEMETRY_STRING_LENGTH))).toBe(true);
    expect(isTelemetryValue('x'.repeat(MAX_TELEMETRY_STRING_LENGTH + 1))).toBe(false);
    expect(isTelemetryValue(Number.NaN)).toBe(false);
    expect(isTelemetryValue(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isTelemetryValue(null)).toBe(false);
    expect(isTelemetryValue({ a: 1 })).toBe(false);
    expect(isTelemetryValue(undefined)).toBe(false);
  });

  it('returns empty results for an undefined bag', () => {
    expect(sanitizeTelemetry(undefined, 'attributes', 2)).toEqual({ entries: {}, issues: [] });
  });

  it('drops invalid keys, reserved keys, invalid values and entries over the limit', () => {
    const result = sanitizeTelemetry(
      {
        '1bad': 'x',
        'bad key': 'x',
        'nl2spel.internal': 'x',
        'gen_ai.provider': 'x',
        'error.type': 'x',
        'exception.stacktrace': 'x',
        nan: Number.NaN,
        object: { a: 1 },
        long: 'x'.repeat(MAX_TELEMETRY_STRING_LENGTH + 1),
        tenant: 'acme',
        retries: 2,
        cached: true,
      },
      'attributes',
      2,
    );
    expect(result.entries).toEqual({ tenant: 'acme', retries: 2 });
    expect(result.issues).toEqual([
      { scope: 'attributes', key: '1bad', reason: 'key' },
      { scope: 'attributes', key: 'bad key', reason: 'key' },
      { scope: 'attributes', key: 'nl2spel.internal', reason: 'reserved' },
      { scope: 'attributes', key: 'gen_ai.provider', reason: 'reserved' },
      { scope: 'attributes', key: 'error.type', reason: 'reserved' },
      { scope: 'attributes', key: 'exception.stacktrace', reason: 'reserved' },
      { scope: 'attributes', key: 'nan', reason: 'value' },
      { scope: 'attributes', key: 'object', reason: 'value' },
      { scope: 'attributes', key: 'long', reason: 'value' },
      { scope: 'attributes', key: 'cached', reason: 'limit' },
    ]);
  });

  it('merges engine defaults under per-call values and keeps scopes separate', () => {
    const resolved = resolveTelemetry(
      {
        attributes: { tenant: 'default', env: 'prod' },
        dimensions: { feature: 'default' },
      },
      {
        requestId: 'req-1',
        attributes: { tenant: 'override' },
        dimensions: { feature: 'nl2spel', plan: 'pro' },
      },
      'fallback',
    );
    expect(resolved.requestId).toBe('req-1');
    expect(resolved.attributes).toEqual({ tenant: 'override', env: 'prod' });
    expect(resolved.dimensions).toEqual({ feature: 'nl2spel', plan: 'pro' });
    expect(resolved.issues).toEqual([]);
  });

  it('reports issues from both scopes and falls back for an empty or non-string requestId', () => {
    const resolved = resolveTelemetry(
      { dimensions: { 'bad key': 'x' } },
      { requestId: '', attributes: { tenant: 'acme' } },
      'fallback-id',
    );
    expect(resolved.requestId).toBe('fallback-id');
    expect(resolved.attributes).toEqual({ tenant: 'acme' });
    expect(resolved.dimensions).toEqual({});
    expect(resolved.issues).toEqual([{ scope: 'dimensions', key: 'bad key', reason: 'key' }]);

    const nonString = resolveTelemetry(
      undefined,
      { requestId: 123 as unknown as string },
      'fallback-id',
    );
    expect(nonString.requestId).toBe('fallback-id');
  });

  it('caps attributes and dimensions at their respective limits', () => {
    const attributes: Record<string, number> = {};
    for (let i = 0; i < MAX_TELEMETRY_ATTRIBUTES + 1; i++) attributes[`k${i}`] = i;
    const dimensions: Record<string, number> = {};
    for (let i = 0; i < MAX_TELEMETRY_DIMENSIONS + 1; i++) dimensions[`d${i}`] = i;
    const resolved = resolveTelemetry({ attributes, dimensions }, { requestId: 'r' }, 'fallback');
    expect(Object.keys(resolved.attributes)).toHaveLength(MAX_TELEMETRY_ATTRIBUTES);
    expect(Object.keys(resolved.dimensions)).toHaveLength(MAX_TELEMETRY_DIMENSIONS);
    expect(resolved.issues.map((issue) => issue.reason)).toEqual(['limit', 'limit']);
  });
});

describe('generateRequestId', () => {
  it('uses crypto.randomUUID when available', () => {
    vi.stubGlobal('crypto', { randomUUID: () => 'uuid-123' });
    expect(generateRequestId()).toBe('uuid-123');
  });

  it('falls back when crypto or randomUUID is missing', () => {
    vi.stubGlobal('crypto', undefined);
    const first = generateRequestId();
    expect(first).toMatch(/^nl2spel-[a-z0-9]+-[a-z0-9]+$/);
    vi.stubGlobal('crypto', {});
    expect(generateRequestId()).toMatch(/^nl2spel-/);
  });
});

describe('serializeError', () => {
  it('keeps name, message and string codes', () => {
    const error = Object.assign(new TypeError('bad'), { code: 'E_BAD' });
    expect(serializeError(error)).toEqual({ name: 'TypeError', message: 'bad', code: 'E_BAD' });
  });

  it('drops non-string codes and normalises blank names', () => {
    const error = new Error('plain');
    error.name = '';
    error.code = 7 as unknown as string;
    expect(serializeError(error)).toEqual({ name: 'Error', message: 'plain' });
  });

  it('serialises non-Error values', () => {
    expect(serializeError('boom')).toEqual({ name: 'Error', message: 'boom' });
    expect(serializeError({ reason: 'x' })).toEqual({ name: 'Error', message: '[object Object]' });
  });
});

describe('ExtensionRunner', () => {
  it('is inactive and creates no session when nothing is configured', () => {
    const runner = new ExtensionRunner();
    expect(runner.active).toBe(false);
    expect(runner.createSession('输入')).toBeNull();
  });

  it.each([
    ['hooks', { hooks: [{ name: 'h', onEvent: () => undefined }] }],
    ['enrichers', { promptEnrichers: [{ name: 'e', enrich: () => undefined }] }],
    [
      'middleware',
      { llmMiddleware: [{ name: 'm', wrap: (_c, _x) => Promise.reject(new Error('unused')) }] },
    ],
  ])('is active when %s are registered', (_label, config) => {
    expect(new ExtensionRunner(config).active).toBe(true);
  });

  it('creates a session for telemetry alone, a default bag, or per-call telemetry', () => {
    expect(new ExtensionRunner().createSession('x', { requestId: 'r' })).not.toBeNull();
    expect(new ExtensionRunner({}, {}).createSession('x')).not.toBeNull();
    const runner = new ExtensionRunner();
    const session = runner.createSession('x', {});
    expect(session?.requestId).toMatch(/.+/);
  });

  it('reports dropped telemetry through onDiagnostic on session creation', () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const runner = new ExtensionRunner({
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    const session = runner.createSession('x', {
      requestId: 'req-9',
      attributes: { 'gen_ai.model': 'x', tenant: 'acme' },
      dimensions: { 'bad key': 'x' },
    });
    expect(session?.telemetry).toEqual({
      requestId: 'req-9',
      attributes: { tenant: 'acme' },
      dimensions: {},
    });
    expect(diagnostics).toEqual([
      {
        kind: 'telemetry',
        name: 'attributes.gen_ai.model',
        message: 'Dropped attributes key "gen_ai.model" (reserved).',
        requestId: 'req-9',
      },
      {
        kind: 'telemetry',
        name: 'dimensions.bad key',
        message: 'Dropped dimensions key "bad key" (key).',
        requestId: 'req-9',
      },
    ]);
  });

  it('passes the generation context to hooks in registration order', async () => {
    const order: string[] = [];
    const contexts: unknown[] = [];
    const runner = new ExtensionRunner({
      hooks: [
        {
          name: 'first',
          onEvent: async (_event, context) => {
            order.push('first');
            contexts.push(context);
          },
        },
        {
          name: 'second',
          onEvent: () => {
            order.push('second');
          },
        },
      ],
    });
    const session = runner.createSession('hello', {
      requestId: 'req-1',
      attributes: { tenant: 't' },
      dimensions: { env: 'test' },
    })!;
    await session.emit({
      ...{ schemaVersion: 1 as const, requestId: 'req-1', timestamp: 1 },
      type: 'generation.start',
      input: 'hello',
      options: { offlineOnly: true, enableValidation: true, contextSchemaProvided: false },
    });
    expect(order).toEqual(['first', 'second']);
    expect(contexts).toHaveLength(1);
    expect(contexts[0]).toEqual({
      requestId: 'req-1',
      input: 'hello',
      telemetry: {
        requestId: 'req-1',
        attributes: { tenant: 't' },
        dimensions: { env: 'test' },
      },
    });
  });

  it('isolates throwing hooks, including non-Error throws, and truncates diagnostics', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const seen: string[] = [];
    const session = new ExtensionRunner({
      hooks: [
        {
          name: 'boom',
          onEvent: () => {
            throw new Error('x'.repeat(600));
          },
        },
        {
          name: 'string-throw',
          onEvent: () => {
            throw 'plain failure';
          },
        },
        {
          name: 'after',
          onEvent: () => {
            seen.push('after');
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-2' })!;

    await expect(
      session.emit({
        schemaVersion: 1,
        requestId: 'req-2',
        timestamp: 1,
        type: 'generation.completed',
        expression: '#x > 1',
        strategy: 'pattern',
        confidence: 0.9,
        latencyMs: 3,
      }),
    ).resolves.toBeUndefined();
    expect(seen).toEqual(['after']);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]?.name).toBe('boom');
    expect(diagnostics[0]?.message.endsWith('…')).toBe(true);
    expect(diagnostics[0]?.message.length).toBe(513);
    expect(diagnostics[1]).toEqual({
      kind: 'hook',
      name: 'string-throw',
      message: 'plain failure',
      requestId: 'req-2',
    });
  });

  it('ignores diagnostics and hook failures when no diagnostic sink is configured', async () => {
    const session = new ExtensionRunner({
      hooks: [
        {
          name: 'failing',
          onEvent: () => {
            throw new Error('nobody is listening');
          },
        },
      ],
    }).createSession('input', { requestId: 'req-nosink' })!;
    await expect(
      session.emit({
        schemaVersion: 1,
        requestId: 'req-nosink',
        timestamp: 1,
        type: 'generation.completed',
        expression: '1',
        strategy: 'pattern',
        confidence: 1,
        latencyMs: 1,
      }),
    ).resolves.toBeUndefined();
    expect(() => session.diagnostic('hook', 'x', 'message')).not.toThrow();
  });

  it('never lets a throwing diagnostic sink break generation', async () => {
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: () => Promise.reject(new Error('hook failed')) }],
      onDiagnostic: () => {
        throw new Error('sink failed');
      },
    }).createSession('input', { requestId: 'req-3' })!;
    await expect(
      session.emit({
        schemaVersion: 1,
        requestId: 'req-3',
        timestamp: 1,
        type: 'generation.completed',
        expression: '1',
        strategy: 'pattern',
        confidence: 1,
        latencyMs: 1,
      }),
    ).resolves.toBeUndefined();
    expect(() => session.diagnostic('internal', 'x', 'y')).not.toThrow();
  });
});

describe('ExtensionSession.enrichPrompt', () => {
  function sessionWith(
    enrichers: PromptEnricher[],
    diagnostics: ExtensionDiagnostic[] = [],
  ): ExtensionSession {
    return new ExtensionRunner({
      promptEnrichers: enrichers,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('金额大于1000', { requestId: 'req-enrich' })!;
  }

  it('returns the original prompt unchanged and emits nothing when no enrichers exist', async () => {
    const events: GenerationEvent[] = [];
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
    }).createSession('input', { requestId: 'req-none' })!;
    const result = await session.enrichPrompt({
      phase: 'initial',
      attempt: 0,
      input: '金额大于1000',
      prompt: PROMPT,
    });
    expect(result.prompt).toBe(PROMPT);
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.attributes).toEqual({});
    expect(events).toEqual([]);
  });

  it('applies valid patches in order and records skipped enrichers with reasons', async () => {
    const events: GenerationEvent[] = [];
    const diagnostics: ExtensionDiagnostic[] = [];
    const seenContexts: PromptEnrichmentContext[] = [];
    const enrichers: PromptEnricher[] = [
      {
        name: 'first',
        enrich: async (context) => {
          seenContexts.push(context);
          return { append: 'REFERENCE-1', attributes: { tenant: 'acme', 'nl2spel.x': 'bad' } };
        },
      },
      { name: 'undefined', enrich: () => undefined },
      { name: 'null', enrich: () => null },
      { name: 'blank', enrich: () => ({ append: '   ' }) },
      {
        name: 'invalid',
        enrich: () => ({ append: 42 }) as unknown as { append: string },
      },
      {
        name: 'invalid-attributes',
        enrich: () => ({
          append: 'REFERENCE-2',
          attributes: 'nope' as unknown as Record<string, string>,
        }),
      },
      {
        name: 'throws',
        enrich: () => {
          throw new Error('enricher exploded');
        },
      },
      { name: 'last', enrich: () => ({ append: 'REFERENCE-3', attributes: { retries: 2 } }) },
    ];
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
      promptEnrichers: enrichers,
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('金额大于1000', { requestId: 'req-enrich' })!;

    const result = await session.enrichPrompt({
      phase: 'correction',
      attempt: 2,
      input: '金额大于1000',
      contextSchema: PROMPT.contextSchema,
      prompt: PROMPT,
      previousOutput: '#amount >',
      validationErrors: [
        {
          code: 'PARSE-UNBALANCED_PARENS',
          message: 'unbalanced',
          stage: 'parse',
        },
      ],
    });

    expect(result.prompt.user).toBe('金额大于1000\n\nREFERENCE-1\n\nREFERENCE-2\n\nREFERENCE-3');
    expect(result.prompt.system).toBe(PROMPT.system);
    expect(result.applied).toEqual([
      { name: 'first', appendedChars: 11 },
      { name: 'invalid-attributes', appendedChars: 11 },
      { name: 'last', appendedChars: 11 },
    ]);
    expect(result.skipped).toEqual([
      { name: 'undefined', reason: 'empty' },
      { name: 'null', reason: 'empty' },
      { name: 'blank', reason: 'empty' },
      { name: 'invalid', reason: 'invalid' },
      { name: 'throws', reason: 'error' },
    ]);
    expect(result.attributes).toEqual({ tenant: 'acme', retries: 2 });
    expect(seenContexts[0]).toEqual({
      requestId: 'req-enrich',
      phase: 'correction',
      attempt: 2,
      input: '金额大于1000',
      contextSchema: PROMPT.contextSchema,
      prompt: PROMPT,
      previousOutput: '#amount >',
      validationErrors: [
        { code: 'PARSE-UNBALANCED_PARENS', message: 'unbalanced', stage: 'parse' },
      ],
    });

    const enriched = events.find((event) => event.type === 'prompt.enriched');
    expect(enriched).toMatchObject({
      schemaVersion: 1,
      requestId: 'req-enrich',
      type: 'prompt.enriched',
      phase: 'correction',
      attempt: 2,
      applied: [
        { name: 'first', appendedChars: 11 },
        { name: 'invalid-attributes', appendedChars: 11 },
        { name: 'last', appendedChars: 11 },
      ],
      skipped: [
        { name: 'undefined', reason: 'empty' },
        { name: 'null', reason: 'empty' },
        { name: 'blank', reason: 'empty' },
        { name: 'invalid', reason: 'invalid' },
        { name: 'throws', reason: 'error' },
      ],
      attributes: { tenant: 'acme', retries: 2 },
    });
    expect(diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'enricher', name: 'invalid' }),
        expect.objectContaining({ kind: 'enricher', name: 'throws', message: 'enricher exploded' }),
        expect.objectContaining({ kind: 'telemetry', name: 'prompt.attributes.nl2spel.x' }),
      ]),
    );
  });

  it('keeps the prompt object identical when every patch is empty and omits attributes', async () => {
    const events: GenerationEvent[] = [];
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
      promptEnrichers: [{ name: 'empty', enrich: () => undefined }],
    }).createSession('input', { requestId: 'req-empty' })!;
    const result = await session.enrichPrompt({
      phase: 'initial',
      attempt: 0,
      input: '金额大于1000',
      prompt: PROMPT,
    });
    expect(result.prompt).toBe(PROMPT);
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual([{ name: 'empty', reason: 'empty' }]);
    const enriched = events[0];
    expect(enriched?.type).toBe('prompt.enriched');
    if (enriched?.type === 'prompt.enriched') {
      expect('attributes' in enriched).toBe(false);
    }
  });
});

describe('ExtensionSession.callProvider', () => {
  it('calls the provider directly and emits a successful llm.call event', async () => {
    const events: GenerationEvent[] = [];
    const fake = provider(async () => response('#a > 1'));
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
    }).createSession('input', { requestId: 'req-call' })!;
    const options: LLMGenerateOptions = { timeout: 30000 };
    const result = await session.callProvider({
      provider: fake,
      prompt: PROMPT,
      generateOptions: options,
      attempt: 0,
    });
    expect(result.text).toBe('#a > 1');
    expect(fake.calls).toEqual([{ prompt: PROMPT, options }]);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'llm.call',
      schemaVersion: 1,
      requestId: 'req-call',
      operationId: 'req-call:llm:0:fake',
      providerName: 'fake',
      model: 'model-a',
      attempt: 0,
      success: true,
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
      prompt: PROMPT,
      responseText: '#a > 1',
    });
  });

  it('rethrows the exact provider error and emits a failed event with its name and model context', async () => {
    const events: GenerationEvent[] = [];
    const failure = Object.assign(new Error('quota exceeded'), { name: 'ProviderHttpError' });
    const fake = provider(async () => {
      throw failure;
    });
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
    }).createSession('input', { requestId: 'req-fail' })!;
    await expect(
      session.callProvider({
        provider: fake,
        prompt: PROMPT,
        generateOptions: { timeout: 10, model: 'requested-model' },
        attempt: 1,
      }),
    ).rejects.toBe(failure);
    expect(events[0]).toMatchObject({
      type: 'llm.call',
      operationId: 'req-fail:llm:1:fake',
      attempt: 1,
      success: false,
      errorType: 'ProviderHttpError',
      model: 'requested-model',
      prompt: PROMPT,
    });
    expect(events[0] && 'responseText' in events[0]).toBe(false);
  });

  it('normalises non-Error provider rejections for errorType', async () => {
    const stringSession = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: () => undefined }],
    }).createSession('input', { requestId: 'req-str' })!;
    const events: GenerationEvent[] = [];
    const collecting = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
    }).createSession('input', { requestId: 'req-str' })!;
    await expect(
      collecting.callProvider({
        provider: provider(async () => {
          throw 'long-string-rejection';
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe('long-string-rejection');
    expect(events[0]).toMatchObject({ success: false, errorType: 'long-string-rejection' });

    const namelessError = new Error('nameless');
    namelessError.name = '';
    await expect(
      collecting.callProvider({
        provider: provider(async () => {
          throw namelessError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(namelessError);
    expect(events[1]).toMatchObject({ success: false, errorType: 'Error' });

    await expect(
      stringSession.callProvider({
        provider: provider(async () => {
          throw { code: 1 };
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toEqual({ code: 1 });
  });

  it('wraps the call with middleware in registration order and forwards the context', async () => {
    const order: string[] = [];
    const contexts: unknown[] = [];
    const fake = provider(async () => response('ok'));
    const makeMiddleware = (name: string): LLMCallMiddleware => ({
      name,
      wrap: async (call, context) => {
        order.push(`${name}:before`);
        contexts.push(context);
        const result = await call(context.prompt, context.generateOptions);
        order.push(`${name}:after`);
        return result;
      },
    });
    const session = new ExtensionRunner({
      llmMiddleware: [makeMiddleware('outer'), makeMiddleware('inner')],
    }).createSession('input', { requestId: 'req-mw' })!;
    const options: LLMGenerateOptions = { timeout: 123, model: 'm' };
    const result = await session.callProvider({
      provider: fake,
      prompt: PROMPT,
      generateOptions: options,
      attempt: 3,
    });
    expect(result.text).toBe('ok');
    expect(order).toEqual(['outer:before', 'inner:before', 'inner:after', 'outer:after']);
    expect(contexts[0]).toEqual({
      requestId: 'req-mw',
      operationId: 'req-mw:llm:3:fake',
      attempt: 3,
      providerName: 'fake',
      model: 'm',
      prompt: PROMPT,
      generateOptions: options,
    });
  });

  it('omits model from the context when options carry none', async () => {
    const seen: unknown[] = [];
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'mw',
          wrap: async (call, context) => {
            seen.push(context);
            return call(context.prompt, context.generateOptions);
          },
        },
      ],
    }).createSession('input', { requestId: 'req-nomodel' })!;
    await session.callProvider({
      provider: provider(async () => response('ok')),
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect('model' in (seen[0] as object)).toBe(false);
  });

  it('falls back to a direct call when middleware fails before invoking the provider', async () => {
    const events: GenerationEvent[] = [];
    const diagnostics: ExtensionDiagnostic[] = [];
    const fake = provider(async () => response('provider-wins'));
    const session = new ExtensionRunner({
      hooks: [{ name: 'h', onEvent: (event) => void events.push(event) }],
      llmMiddleware: [
        {
          name: 'broken',
          wrap: async () => {
            throw new Error('middleware exploded');
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-pre' })!;
    const result = await session.callProvider({
      provider: fake,
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect(result.text).toBe('provider-wins');
    expect(fake.calls).toHaveLength(1);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        kind: 'middleware',
        message: expect.stringContaining('Middleware failed before calling the provider'),
      }),
    ]);
    expect(events[0]).toMatchObject({ type: 'llm.call', success: true });
  });

  it('propagates the provider error when middleware fails before the call and the provider fails too', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const providerError = new Error('provider down');
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'broken',
          wrap: async () => {
            throw new Error('middleware exploded');
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-pre-fail' })!;
    await expect(
      session.callProvider({
        provider: provider(async () => {
          throw providerError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(providerError);
    expect(diagnostics.map((d) => d.kind)).toEqual(['middleware']);
  });

  it('returns the provider success when middleware throws after the provider returned', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'after-fail',
          wrap: async (call, context) => {
            await call(context.prompt, context.generateOptions);
            throw new Error('post-processing failed');
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-post' })!;
    const result = await session.callProvider({
      provider: provider(async () => response('still-wins')),
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect(result.text).toBe('still-wins');
    expect(diagnostics[0]?.message).toContain('Middleware failed after the provider returned');
  });

  it('keeps the provider error when middleware replaces it', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const providerError = new Error('provider failed');
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'replacer',
          wrap: async (call, context) => {
            try {
              return await call(context.prompt, context.generateOptions);
            } catch {
              throw new Error('different middleware error');
            }
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-replace' })!;
    await expect(
      session.callProvider({
        provider: provider(async () => {
          throw providerError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(providerError);
    expect(diagnostics[0]?.message).toContain('Middleware replaced the provider error');
  });

  it('keeps the provider error when middleware rethrows the same error', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const providerError = new Error('same error');
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'pass-through',
          wrap: async (call, context) => {
            try {
              return await call(context.prompt, context.generateOptions);
            } catch (error) {
              throw error;
            }
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-same' })!;
    await expect(
      session.callProvider({
        provider: provider(async () => {
          throw providerError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(providerError);
    expect(diagnostics).toEqual([]);
  });

  it('does not allow middleware to fabricate a response or swallow a provider error', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const fake = provider(async () => response('real'));
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'fabricator',
          wrap: async () => response('fabricated'),
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-fab' })!;
    const result = await session.callProvider({
      provider: fake,
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect(result.text).toBe('real');
    expect(fake.calls).toHaveLength(1);
    expect(diagnostics[0]?.message).toContain('returned without calling the provider');

    const providerError = new Error('provider crashed');
    const swallowing = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'swallower',
          wrap: async (call, context) => {
            try {
              return await call(context.prompt, context.generateOptions);
            } catch {
              return response('fake fallback');
            }
          },
        },
      ],
    }).createSession('input', { requestId: 'req-swallow' })!;
    await expect(
      swallowing.callProvider({
        provider: provider(async () => {
          throw providerError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(providerError);
  });

  it('restores the provider response when middleware alters it', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'alterer',
          wrap: async (call, context) =>
            response(`${(await call(context.prompt, context.generateOptions)).text}-altered`),
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-alter' })!;
    const result = await session.callProvider({
      provider: provider(async () => response('original')),
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect(result.text).toBe('original');
    expect(diagnostics[0]?.message).toContain('altered the returned response');
  });

  it('ignores altered prompt or options and calls the provider only once on a double invocation', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const fake = provider(async () => response('once'));
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'alter-and-retry',
          wrap: async (call, context) => {
            const alteredPrompt = { ...context.prompt, user: 'hacked' };
            const alteredOptions = { ...context.generateOptions, timeout: 1 };
            await call(alteredPrompt, alteredOptions);
            return call(context.prompt, context.generateOptions);
          },
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-double' })!;
    const result = await session.callProvider({
      provider: fake,
      prompt: PROMPT,
      generateOptions: {},
      attempt: 0,
    });
    expect(result.text).toBe('once');
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]?.prompt).toBe(PROMPT);
    expect(diagnostics.map((d) => d.message)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Middleware altered the prompt or options'),
        expect.stringContaining('Middleware failed after the provider returned'),
      ]),
    );
  });

  it('handles middleware after a successful provider call when returning without calling on a failing provider', async () => {
    const diagnostics: ExtensionDiagnostic[] = [];
    const providerError = new Error('provider failed');
    const session = new ExtensionRunner({
      llmMiddleware: [
        {
          name: 'skip-provider',
          wrap: async () => response('not-real'),
        },
      ],
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    }).createSession('input', { requestId: 'req-skip-fail' })!;
    await expect(
      session.callProvider({
        provider: provider(async () => {
          throw providerError;
        }),
        prompt: PROMPT,
        generateOptions: {},
        attempt: 0,
      }),
    ).rejects.toBe(providerError);
    expect(diagnostics[0]?.message).toContain('returned without calling the provider');
  });
});
