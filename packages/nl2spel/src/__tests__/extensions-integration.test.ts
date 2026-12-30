import { describe, it, expect } from 'vitest';
import {
  NL2SpelEngine,
  StrategyRouter,
  ProviderRegistry,
  SelfCorrectionLoop,
  ValidationPipeline,
} from '../index.js';
import type {
  ExtensionConfig,
  GenerationEvent,
  LLMGenerateOptions,
  LLMCapabilities,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
  PromptEnricher,
  PromptPatch,
  TelemetryContext,
  ExtensionDiagnostic,
  SelfCorrectionHooks,
  ValidationError,
} from '../index.js';
import type { ContextSchema } from '@agentix-e/spel-ts';

const ORDER_SCHEMA: ContextSchema = {
  root: {
    name: 'order',
    type: 'Order',
    fields: {
      amount: { type: 'number', description: '订单金额' },
      status: { type: 'string', description: '订单状态' },
      paid: { type: 'boolean', description: '是否支付' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

const STRICT_SCHEMA: ContextSchema = {
  root: {
    name: 'user',
    type: 'User',
    fields: { name: { type: 'string' } },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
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
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    latencyMs: 15,
    finishReason: 'stop',
    providerName: 'fake',
    ...overrides,
  };
}

interface ScriptedProvider extends LLMProvider {
  calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }>;
}

function scriptedProvider(
  name: string,
  responses: Array<
    string | Error | ((prompt: LLMPrompt, options?: LLMGenerateOptions) => LLMResponse)
  >,
): ScriptedProvider {
  const calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }> = [];
  let index = 0;
  return {
    name,
    capabilities: CAPABILITIES,
    calls,
    generate: async (prompt, options) => {
      calls.push({ prompt, options });
      const next = responses[Math.min(index, responses.length - 1)];
      index += 1;
      if (next instanceof Error) throw next;
      if (typeof next === 'function') return next(prompt, options);
      return response(next ?? '', { providerName: name });
    },
    isAvailable: async () => true,
  };
}

function hookCollector(): { events: GenerationEvent[]; config: ExtensionConfig } {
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

function types(events: GenerationEvent[]): string[] {
  return events.map((event) => event.type);
}

describe('StrategyRouter extension events', () => {
  it('emits validation, pattern and context for an accepted pattern result', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), { extensions: config });
    const telemetry: TelemetryContext = {
      requestId: 'req-router-1',
      attributes: { tenant: 'acme' },
      dimensions: { env: 'test' },
    };
    const result = await router.generate('金额大于1000', ORDER_SCHEMA, undefined, {
      telemetry,
    });
    expect(result.strategy).toBe('pattern');
    expect(types(events)).toEqual(['validation.completed', 'layer.pattern']);
    expect(events[0]).toMatchObject({
      schemaVersion: 1,
      requestId: 'req-router-1',
      type: 'validation.completed',
      attempt: 0,
      origin: 'candidate',
      result: { valid: true },
    });
    expect(events[1]).toMatchObject({
      type: 'layer.pattern',
      matched: true,
      accepted: true,
      confidence: result.confidence,
    });
    expect(events[1]?.type === 'layer.pattern' && events[1].patternId).toBeTruthy();
  });

  it('emits a failed pattern candidate and accepts the LLM route through the full pipeline', async () => {
    const { events, config } = hookCollector();
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: config,
    });
    const result = await router.generate(
      '请帮我判断订单金额是否符合条件',
      ORDER_SCHEMA,
      undefined,
      {
        telemetry: { requestId: 'req-router-2' },
      },
    );
    expect(result.strategy).toBe('llm-api');
    const patternEvent = events.find((event) => event.type === 'layer.pattern');
    expect(patternEvent).toMatchObject({ matched: true, accepted: false });
    expect(
      patternEvent && patternEvent.type === 'layer.pattern' && patternEvent.confidence,
    ).toBeGreaterThan(0);
    const templateEvent = events.find((event) => event.type === 'layer.template');
    expect(templateEvent).toBeDefined();
    expect(templateEvent).toMatchObject({ accepted: false });
    expect(events.find((event) => event.type === 'layer.llm')).toMatchObject({
      providerCount: 1,
      providersTried: ['fake'],
    });
    expect(
      events.some(
        (event) =>
          event.type === 'validation.completed' &&
          event.origin === 'initial' &&
          event.attempt === 0,
      ),
    ).toBe(true);
    expect(events.find((event) => event.type === 'self-correction.completed')).toMatchObject({
      corrected: false,
      attempts: 0,
      logs: [],
    });
    expect(events.find((event) => event.type === 'llm.call')).toMatchObject({
      type: 'llm.call',
      providerName: 'fake',
      attempt: 0,
      success: true,
      responseText: '#order.amount > 1000',
      prompt: expect.objectContaining({ user: expect.any(String) }),
    });
  });

  it('reports a matched pattern that candidate validation rejects, then falls through', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), {
      extensions: config,
    });
    await expect(
      router.generate('订单金额大于1000', STRICT_SCHEMA, undefined, {
        telemetry: { requestId: 'req-router-3' },
      }),
    ).rejects.toThrow('No LLM providers available');
    const validation = events.find(
      (event) => event.type === 'validation.completed' && event.origin === 'candidate',
    );
    expect(validation).toMatchObject({ result: { valid: false } });
    expect(events.find((event) => event.type === 'layer.pattern')).toMatchObject({
      matched: true,
      accepted: false,
    });
    expect(events.find((event) => event.type === 'layer.llm')).toMatchObject({
      providerCount: 0,
      providersTried: [],
    });
  });

  it('emits a front-end template acceptance when the pattern layer is suppressed', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), {
      patternMinConfidence: 1.1,
      templateMinConfidence: 0.1,
      extensions: config,
    });
    const result = await router.generate('金额大于1000', ORDER_SCHEMA, undefined, {
      telemetry: { requestId: 'req-router-template' },
    });
    expect(result.strategy).toBe('template');
    const templateEvent = events.find((event) => event.type === 'layer.template');
    expect(templateEvent).toMatchObject({
      matched: true,
      accepted: true,
      unfilledSlots: 0,
    });
    expect(
      templateEvent && templateEvent.type === 'layer.template' && templateEvent.templateName,
    ).toBeTruthy();
  });

  it('emits template rejection details when a template exists but is below threshold', async () => {
    const { events, config } = hookCollector();
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: config,
    });
    await router.generate('金额大于1000', ORDER_SCHEMA, undefined, {
      telemetry: { requestId: 'req-router-template-reject' },
    });
    const templateEvent = events.find((event) => event.type === 'layer.template');
    expect(templateEvent).toMatchObject({ matched: true, accepted: false });
    expect(
      templateEvent && templateEvent.type === 'layer.template' && templateEvent.unfilledSlots,
    ).toBeGreaterThanOrEqual(0);
  });

  it('emits a template rejection without template details when no template matches', async () => {
    const { events, config } = hookCollector();
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, { extensions: config });
    await router.generate('zzz unknown phrase', ORDER_SCHEMA, undefined, {
      telemetry: { requestId: 'req-router-no-template' },
    });
    const templateEvent = events.find((event) => event.type === 'layer.template');
    expect(templateEvent).toMatchObject({ matched: false, accepted: false });
    if (templateEvent && templateEvent.type === 'layer.template') {
      expect('templateName' in templateEvent).toBe(false);
    }
  });

  it('emits an accepted decomposition event for compound input', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), { extensions: config });
    const result = await router.generate('金额大于1000且金额小于5000', ORDER_SCHEMA, undefined, {
      telemetry: { requestId: 'req-decomp' },
    });
    expect(result.strategy).toBe('pattern');
    expect(result.expression).toBe('(#amount > 1000) and (#amount < 5000)');
    expect(events.find((event) => event.type === 'layer.decomposition')).toMatchObject({
      compound: true,
      clauseCount: 2,
      accepted: true,
    });
  });

  it('emits a rejected decomposition event when the joined expression fails validation', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), { extensions: config });
    await expect(
      router.generate('订单金额大于1000且金额小于5000', STRICT_SCHEMA, undefined, {
        telemetry: { requestId: 'req-decomp-reject' },
      }),
    ).rejects.toThrow('No LLM providers available');
    expect(events.find((event) => event.type === 'layer.decomposition')).toMatchObject({
      compound: true,
      clauseCount: 2,
      accepted: false,
    });
  });

  it('emits a rejected decomposition event without details when a clause cannot be converted', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), { extensions: config });
    await expect(
      router.generate('金额大于1000且zzz', ORDER_SCHEMA, undefined, {
        telemetry: { requestId: 'req-decomp-fail' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_UNCONVERTIBLE_CLAUSE' });
    const decomposition = events.find((event) => event.type === 'layer.decomposition');
    expect(decomposition).toMatchObject({ compound: true, accepted: false });
    if (decomposition && decomposition.type === 'layer.decomposition') {
      expect('clauseCount' in decomposition).toBe(false);
    }
  });

  it('skips validation events when validation is disabled', async () => {
    const { events, config } = hookCollector();
    const router = new StrategyRouter(new ProviderRegistry(), { extensions: config });
    await router.generate('订单金额大于1000', ORDER_SCHEMA, undefined, {
      enableValidation: false,
      telemetry: { requestId: 'req-no-validation' },
    });
    expect(types(events)).toEqual(['layer.pattern']);
  });

  it('emits a pattern acceptance after AutoFix repairs a broken custom pattern', async () => {
    const { events, config } = hookCollector();
    const engine = new NL2SpelEngine({ extensions: config });
    engine.registerPattern({
      id: 'custom-autofix',
      match: /自定义校验\s*(?<value>\d+)/,
      spelTemplate: '#order.amount === {value}',
      slots: {
        value: { key: 'value', type: 'number', transform: 'toNumber' },
      },
      priority: 100,
      tags: ['custom'],
      examples: [],
      difficulty: 'easy',
      confidence: 0.99,
    });
    const result = await engine.generate('自定义校验 1000', {
      contextSchema: ORDER_SCHEMA,
      telemetry: { requestId: 'req-autofix' },
    });
    expect(result.expression).toBe('#order.amount == 1000');
    expect(events.find((event) => event.type === 'layer.pattern')).toMatchObject({
      matched: true,
      accepted: true,
      patternId: 'custom-autofix',
      confidence: 0.99 * 0.95,
    });
    const candidateValidations = events.filter(
      (event) => event.type === 'validation.completed' && event.origin === 'candidate',
    );
    expect(
      candidateValidations
        .slice(0, 2)
        .map((event) => (event.type === 'validation.completed' ? event.result.valid : null)),
    ).toEqual([false, true]);
  });

  it('does not run self-correction when it is disabled per call', async () => {
    const { events, config } = hookCollector();
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: config,
    });
    await router.generate('请帮我判断订单金额是否符合条件', ORDER_SCHEMA, undefined, {
      enableSelfCorrection: false,
      telemetry: { requestId: 'req-no-correction' },
    });
    expect(events.some((event) => event.type === 'self-correction.completed')).toBe(false);
    expect(
      events.some((event) => event.type === 'validation.completed' && event.origin === 'initial'),
    ).toBe(false);
  });
});

describe('StrategyRouter prompt enrichment, middleware and self-correction', () => {
  it('enriches the initial and correction prompts, numbers attempts and emits completion', async () => {
    const { events, config } = hookCollector();
    const provider = scriptedProvider('fake', ['#order.amount >', '#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const enricherCalls: Array<{
      phase: string;
      attempt: number;
      previousOutput?: string;
      errors?: number;
    }> = [];
    const enricher: PromptEnricher = {
      name: 'memory',
      enrich: (context) => {
        enricherCalls.push({
          phase: context.phase,
          attempt: context.attempt,
          ...(context.previousOutput !== undefined
            ? { previousOutput: context.previousOutput }
            : {}),
          ...(context.validationErrors ? { errors: context.validationErrors.length } : {}),
        });
        return {
          append: `REF-${context.phase}-${context.attempt}`,
          attributes: { pack: `p-${context.attempt}` },
        };
      },
    };
    const middlewareAttempts: number[] = [];
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: {
        ...config,
        promptEnrichers: [enricher],
        llmMiddleware: [
          {
            name: 'observer',
            wrap: async (call, context) => {
              middlewareAttempts.push(context.attempt);
              return call(context.prompt, context.generateOptions);
            },
          },
        ],
      },
    });
    const result = await router.generate(
      '请帮我判断订单金额是否符合条件',
      ORDER_SCHEMA,
      undefined,
      {
        telemetry: { requestId: 'req-enrich-flow' },
      },
    );
    expect(result.strategy).toBe('llm-api');
    expect(result.expression).toBe('#order.amount > 1000');
    expect(enricherCalls).toEqual([
      { phase: 'initial', attempt: 0 },
      {
        phase: 'correction',
        attempt: 1,
        previousOutput: '#order.amount >',
        errors: expect.any(Number),
      },
    ]);
    expect(middlewareAttempts).toEqual([0, 1]);
    expect(provider.calls[0]?.prompt.user).toContain('REF-initial-0');
    expect(provider.calls[1]?.prompt.user).toContain('REF-correction-1');
    expect(provider.calls[1]?.prompt.user).toContain(
      'The previous generated expression was INVALID',
    );
    expect(provider.calls[1]?.prompt.user.indexOf('REF-correction-1')).toBeGreaterThan(
      provider.calls[1]!.prompt.user.indexOf('Generate ONLY'),
    );
    const enrichedEvents = events.filter((event) => event.type === 'prompt.enriched');
    expect(enrichedEvents).toHaveLength(2);
    expect(enrichedEvents[0]).toMatchObject({
      phase: 'initial',
      attempt: 0,
      applied: [{ name: 'memory', appendedChars: 13 }],
      attributes: { pack: 'p-0' },
    });
    expect(enrichedEvents[1]).toMatchObject({
      phase: 'correction',
      attempt: 1,
      applied: [{ name: 'memory', appendedChars: 16 }],
      attributes: { pack: 'p-1' },
    });
    expect(
      events
        .filter((event) => event.type === 'llm.call')
        .map((event) =>
          event.type === 'llm.call' ? { attempt: event.attempt, success: event.success } : null,
        ),
    ).toEqual([
      { attempt: 0, success: true },
      { attempt: 1, success: true },
    ]);
    expect(
      events
        .filter((event) => event.type === 'validation.completed')
        .map((event) =>
          event.type === 'validation.completed'
            ? { origin: event.origin, attempt: event.attempt, valid: event.result.valid }
            : null,
        ),
    ).toEqual([
      { origin: 'initial', attempt: 0, valid: false },
      { origin: 'correction', attempt: 1, valid: true },
    ]);
    expect(events.find((event) => event.type === 'self-correction.completed')).toMatchObject({
      corrected: true,
      attempts: 1,
    });
  });

  it('emits llm.call failure events and falls back to the next provider', async () => {
    const { events, config } = hookCollector();
    const firstError = Object.assign(new Error('rate limited'), { name: 'ProviderHttpError' });
    const failing = scriptedProvider('first', [firstError]);
    const fallback = scriptedProvider('second', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(failing, 10);
    registry.register(fallback, 5);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: config,
    });
    const result = await router.generate(
      '请帮我判断订单金额是否符合条件',
      ORDER_SCHEMA,
      undefined,
      {
        telemetry: { requestId: 'req-fallback' },
      },
    );
    expect(result.metadata.providerName).toBe('second');
    expect(events.find((event) => event.type === 'layer.llm')).toMatchObject({
      providersTried: ['first', 'second'],
      providerCount: 2,
    });
    const calls = events.filter((event) => event.type === 'llm.call');
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({
      providerName: 'first',
      success: false,
      errorType: 'ProviderHttpError',
    });
    expect(calls[1]).toMatchObject({ providerName: 'second', success: true, attempt: 0 });
  });

  it('reports Unknown when the last provider rejects with a non-Error value', async () => {
    const { config } = hookCollector();
    const provider = scriptedProvider('odd', []);
    provider.generate = async () => {
      throw undefined;
    };
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: config,
    });
    await expect(
      router.generate('请帮我判断订单金额是否符合条件', ORDER_SCHEMA, undefined, {
        telemetry: { requestId: 'req-unknown' },
      }),
    ).rejects.toMatchObject({
      code: 'NL2SPEL_ALL_PROVIDERS_FAILED',
      message: 'All LLM providers failed. Last error: Unknown',
    });
  });

  it('runs middleware around the direct provider call without an active session', async () => {
    const attempts: number[] = [];
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const registry = new ProviderRegistry();
    registry.register(provider);
    const router = new StrategyRouter(registry, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: {
        llmMiddleware: [
          {
            name: 'mw',
            wrap: async (call, context) => {
              attempts.push(context.attempt);
              return call(context.prompt, context.generateOptions);
            },
          },
        ],
      },
    });
    await router.generate('请帮我判断订单金额是否符合条件', ORDER_SCHEMA);
    expect(attempts).toEqual([0]);
    expect(provider.calls).toHaveLength(1);
  });
});

describe('NL2SpelEngine extension lifecycle', () => {
  it('emits generation.start, validation, pattern and generation.completed with telemetry', async () => {
    const { events, config } = hookCollector();
    const engine = new NL2SpelEngine({ extensions: config });
    const result = await engine.generate('金额大于1000', {
      contextSchema: ORDER_SCHEMA,
      telemetry: {
        requestId: 'req-engine-1',
        attributes: { tenant: 'acme' },
        dimensions: { env: 'test' },
      },
    });
    expect(result.strategy).toBe('pattern');
    expect(types(events)).toEqual([
      'generation.start',
      'validation.completed',
      'layer.pattern',
      'generation.completed',
    ]);
    expect(events[0]).toMatchObject({
      type: 'generation.start',
      requestId: 'req-engine-1',
      input: '金额大于1000',
      options: {
        offlineOnly: false,
        enableValidation: true,
        contextSchemaProvided: true,
      },
    });
    expect(events[3]).toMatchObject({
      type: 'generation.completed',
      requestId: 'req-engine-1',
      expression: result.expression,
      strategy: 'pattern',
      confidence: result.confidence,
      latencyMs: result.latencyMs,
    });
    expect(events.every((event) => event.requestId === 'req-engine-1')).toBe(true);
  });

  it('creates a session from engine telemetry defaults alone and reports diagnostics', async () => {
    const { events, config } = hookCollector();
    const diagnostics: ExtensionDiagnostic[] = [];
    const engine = new NL2SpelEngine({
      extensions: {
        ...config,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      },
      telemetry: {
        attributes: { app: 'demo', 'gen_ai.system': 'bad' },
        dimensions: { env: 'prod' },
      },
    });
    await engine.generate('订单金额大于1000', {
      telemetry: { attributes: { tenant: 't1' }, dimensions: { env: 'test' } },
    });
    const start = events[0];
    expect(start?.type).toBe('generation.start');
    expect(start?.requestId).toMatch(/.+/);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        kind: 'telemetry',
        name: 'attributes.gen_ai.system',
      }),
    ]);
    // Per-call dimensions override the engine default; the attribute default survives.
    const contexts: string[] = [];
    const observation = new NL2SpelEngine({
      extensions: {
        hooks: [
          {
            name: 'ctx',
            onEvent: (_event, context) => {
              contexts.push(JSON.stringify(context.telemetry));
            },
          },
        ],
      },
      telemetry: { attributes: { app: 'demo' }, dimensions: { env: 'prod' } },
    });
    await observation.generate('订单金额大于1000', {
      telemetry: {
        requestId: 'req-merge',
        attributes: { tenant: 't1' },
        dimensions: { env: 'test' },
      },
    });
    expect(JSON.parse(contexts[0] ?? '{}')).toEqual({
      requestId: 'req-merge',
      attributes: { app: 'demo', tenant: 't1' },
      dimensions: { env: 'test' },
    });
  });

  it('keeps the generation path free of sessions when nothing is configured', async () => {
    const engine = new NL2SpelEngine();
    const result = await engine.generate('订单金额大于1000');
    expect(result.expression).toContain('>');
    expect(result.strategy).toBe('pattern');
    expect(result.debugInfo).toBeUndefined();
    // An explicit empty telemetry bag is configuration and therefore creates a session id.
    const router = new StrategyRouter(new ProviderRegistry());
    expect(router.createExtensionSession('x')).toBeNull();
    const session = router.createExtensionSession('x', {});
    expect(session?.requestId).toMatch(/.+/);
  });

  it('emits generation.failed at the route, finalize and offline stages', async () => {
    const { events, config } = hookCollector();
    const engine = new NL2SpelEngine({ extensions: config });
    await expect(
      engine.generate('zzz unknown phrase', { telemetry: { requestId: 'req-fail-route' } }),
    ).rejects.toThrow('No LLM providers available');
    expect(events.at(-1)).toMatchObject({
      type: 'generation.failed',
      requestId: 'req-fail-route',
      stage: 'route',
      error: { name: 'Error', code: 'NL2SPEL_NO_PROVIDER', message: 'No LLM providers available' },
    });

    const finalizeEvents = hookCollector();
    const strict = new NL2SpelEngine({ extensions: finalizeEvents.config });
    await expect(
      strict.generate('金额大于1000', {
        minConfidence: 1.1,
        telemetry: { requestId: 'req-fail-finalize' },
      }),
    ).rejects.toThrow(/confidence .* is below the minimum/);
    expect(finalizeEvents.events.at(-1)).toMatchObject({
      type: 'generation.failed',
      stage: 'finalize',
      error: { name: 'Error', code: 'NL2SPEL_LOW_CONFIDENCE' },
    });

    const offlineEvents = hookCollector();
    const offline = new NL2SpelEngine({
      extensions: offlineEvents.config,
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
    });
    await expect(
      offline.generate('zzz unknown phrase', {
        offlineOnly: true,
        telemetry: { requestId: 'req-fail-offline' },
      }),
    ).rejects.toThrow('Cannot generate expression offline');
    expect(offlineEvents.events.at(-1)).toMatchObject({
      type: 'generation.failed',
      stage: 'offline',
      error: { code: 'NL2SPEL_OFFLINE_UNMATCHED' },
    });
  });

  it('emits offline layer events for pattern, decomposition and template results', async () => {
    const { events, config } = hookCollector();
    const engine = new NL2SpelEngine({ extensions: config });

    await engine.generate('金额大于1000', {
      offlineOnly: true,
      telemetry: { requestId: 'req-offline-pattern' },
    });
    expect(types(events)).toEqual(['generation.start', 'layer.pattern', 'generation.completed']);
    expect(events[1]).toMatchObject({ type: 'layer.pattern', matched: true, accepted: true });

    const decomposition = hookCollector();
    const decompositionEngine = new NL2SpelEngine({ extensions: decomposition.config });
    const decompResult = await decompositionEngine.generate('金额大于1000且金额小于5000', {
      offlineOnly: true,
      contextSchema: ORDER_SCHEMA,
      telemetry: { requestId: 'req-offline-decomp' },
    });
    expect(decompResult.expression).toBe('(#amount > 1000) and (#amount < 5000)');
    expect(
      decomposition.events.find((event) => event.type === 'layer.decomposition'),
    ).toMatchObject({ compound: true, clauseCount: 2, accepted: true });

    const template = hookCollector();
    const templateEngine = new NL2SpelEngine({
      extensions: template.config,
      patternMinConfidence: 1.1,
      templateMinConfidence: 0.1,
    });
    const templateResult = await templateEngine.generate('金额大于1000', {
      offlineOnly: true,
      contextSchema: ORDER_SCHEMA,
      minConfidence: 0.1,
      telemetry: { requestId: 'req-offline-template' },
    });
    expect(templateResult.strategy).toBe('template');
    expect(template.events.find((event) => event.type === 'layer.pattern')).toMatchObject({
      matched: true,
      accepted: false,
    });
    expect(template.events.find((event) => event.type === 'layer.template')).toMatchObject({
      matched: true,
      accepted: true,
      unfilledSlots: 0,
    });

    const rejectedTemplate = hookCollector();
    const rejectedEngine = new NL2SpelEngine({
      extensions: rejectedTemplate.config,
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
    });
    await expect(
      rejectedEngine.generate('金额大于1000', {
        offlineOnly: true,
        contextSchema: ORDER_SCHEMA,
        telemetry: { requestId: 'req-offline-template-reject' },
      }),
    ).rejects.toThrow('Cannot generate expression offline');
    expect(rejectedTemplate.events.find((event) => event.type === 'layer.template')).toMatchObject({
      matched: true,
      accepted: false,
    });
  });

  it('gives each batch item its own request id unless one is supplied', async () => {
    const { events, config } = hookCollector();
    const engine = new NL2SpelEngine({ extensions: config });
    await engine.generateBatch(['金额大于1000', '金额大于5000']);
    const starts = events.filter((event) => event.type === 'generation.start');
    expect(starts).toHaveLength(2);
    const ids = new Set(starts.map((event) => event.requestId));
    expect(ids.size).toBe(2);

    const shared = hookCollector();
    const sharedEngine = new NL2SpelEngine({ extensions: shared.config });
    await sharedEngine.generateBatch(['金额大于1000', '金额大于5000'], {
      telemetry: { requestId: 'batch-shared' },
    });
    const sharedStarts = shared.events.filter((event) => event.type === 'generation.start');
    expect(sharedStarts.map((event) => event.requestId)).toEqual(['batch-shared', 'batch-shared']);
  });

  it('passes raw chat config through the engine without altering the default options', async () => {
    const provider = scriptedProvider('fake', ['#order.amount > 1000']);
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
    });
    engine.registerProvider(provider);
    const result = await engine.generate('请帮我判断订单金额是否符合条件', {
      contextSchema: ORDER_SCHEMA,
      preferredProvider: 'fake',
    });
    expect(result.strategy).toBe('llm-api');
    expect(provider.calls[0]?.options).toEqual({ timeout: 30000 });
    expect(result.debugInfo).toBeUndefined();
  });
});

describe('SelfCorrectionHooks', () => {
  const PROMPT: LLMPrompt = {
    system: 'Generate SpEL.',
    user: '金额大于1000',
    contextSchema: ORDER_SCHEMA,
    examples: [],
  };

  it('reports initial, autofix and correction validations and passes attempt numbers', async () => {
    const samples: Array<{ attempt: number; origin: string; valid: boolean; expression: string }> =
      [];
    const prompts: Array<{ attempt: number; previousOutput: string; errors: number }> = [];
    const attempts: number[] = [];
    const loop = new SelfCorrectionLoop();
    const result = await loop.correct(
      '#order.amount >',
      ORDER_SCHEMA,
      async (prompt, attempt) => {
        attempts.push(attempt);
        return response('#order.amount > 1000', {});
      },
      PROMPT,
      {
        onValidation: (sample) => {
          samples.push({
            attempt: sample.attempt,
            origin: sample.origin,
            valid: sample.result.valid,
            expression: sample.expression,
          });
        },
        enrichPrompt: async (sample) => {
          prompts.push({
            attempt: sample.attempt,
            previousOutput: sample.previousOutput,
            errors: sample.validationErrors.length,
          });
          return { ...sample.prompt, user: `${sample.prompt.user}\n\nPATCH` };
        },
      },
    );
    expect(result.valid).toBe(true);
    expect(result.expression).toBe('#order.amount > 1000');
    expect(attempts).toEqual([1]);
    expect(prompts[0]).toMatchObject({ attempt: 1, previousOutput: '#order.amount >' });
    expect(prompts[0]?.errors).toBeGreaterThan(0);
    expect(samples).toEqual([
      { attempt: 0, origin: 'initial', valid: false, expression: '#order.amount >' },
      { attempt: 1, origin: 'correction', valid: true, expression: '#order.amount > 1000' },
    ]);
  });

  it('isolates throwing hooks and falls back to the unenriched correction prompt', async () => {
    const loop = new SelfCorrectionLoop();
    const seenPrompts: LLMPrompt[] = [];
    const result = await loop.correct(
      '#amount (((',
      ORDER_SCHEMA,
      async (prompt) => {
        seenPrompts.push(prompt);
        return response('#amount > 1000', {});
      },
      PROMPT,
      {
        onValidation: () => {
          throw new Error('observer failed');
        },
        enrichPrompt: () => {
          throw new Error('enrich failed');
        },
      },
    );
    expect(result.valid).toBe(true);
    expect(seenPrompts[0]?.user).toContain('The previous generated expression was INVALID');
    expect(seenPrompts[0]?.user).not.toContain('PATCH');
  });

  it('tolerates an explicit undefined hook bag', async () => {
    const loop = new SelfCorrectionLoop();
    const result = await loop.correct(
      '#amount > 1000',
      ORDER_SCHEMA,
      async () => response('#amount > 1000'),
      PROMPT,
      undefined,
    );
    expect(result.valid).toBe(true);
  });

  it('reports correction validation failures with typed errors from the pipeline', async () => {
    const errors: ValidationError[] = [];
    const loop = new SelfCorrectionLoop({ enableAutoFix: false });
    const pipeline = new ValidationPipeline();
    const result = await loop.correct(
      '#amount (((',
      ORDER_SCHEMA,
      async () => response('#amount > 1000'),
      PROMPT,
      {
        onValidation: (sample) => {
          errors.push(...sample.result.errors);
        },
      },
    );
    expect(result.valid).toBe(true);
    expect(pipeline).toBeTruthy();
    expect(errors.some((error) => error.stage === 'parse')).toBe(true);
  });
});
