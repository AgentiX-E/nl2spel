import { describe, it, expect } from 'vitest';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import type { GenerationContext, GenerationEvent, LLMCallContext } from '@agentix-e/nl2spel';
import { SEMCONV, createOtelExtensions } from '../index.js';
import {
  createHarness,
  findPoint,
  histogramMetric,
  llmResponse,
  metric,
  sumMetric,
} from './test-utils.js';

function contextFor(
  requestId: string,
  attributes: Record<string, string | number | boolean> = {},
  dimensions: Record<string, string | number | boolean> = {},
): GenerationContext {
  return {
    requestId,
    input: 'input',
    telemetry: { requestId, attributes, dimensions },
  };
}

function base(requestId: string) {
  return { schemaVersion: 1 as const, requestId, timestamp: Date.now() };
}

describe('OtelAdapter synthetic lifecycle events', () => {
  it('creates a root span lazily and filters reserved host keys', async () => {
    const harness = createHarness();
    const hook = harness.extensions.hooks![0]!;
    const context = contextFor(
      'req-synth',
      { tenant: 'acme', 'nl2spel.reserved': 'drop-me' },
      { env: 'test', 'gen_ai.reserved': 'drop-me' },
    );
    await hook.onEvent(
      {
        ...base('req-synth'),
        type: 'layer.pattern',
        matched: false,
        accepted: false,
      },
      context,
    );
    await hook.onEvent(
      { ...base('req-synth'), type: 'layer.decomposition', compound: true, accepted: false },
      context,
    );
    await hook.onEvent(
      { ...base('req-synth'), type: 'layer.template', matched: false, accepted: false },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-synth'),
        type: 'prompt.enriched',
        phase: 'initial',
        attempt: 0,
        applied: [],
        skipped: [],
      },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-synth'),
        type: 'generation.completed',
        expression: '#x',
        strategy: 'pattern',
        confidence: 0.5,
        latencyMs: 2,
      },
      context,
    );

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.attributes.tenant).toBe('acme');
    expect(root.attributes['nl2spel.reserved']).toBeUndefined();
    expect(root.attributes[SEMCONV.attributes.strategy]).toBe('pattern');
    const pattern = harness.span(SEMCONV.spans.pattern);
    expect(pattern.attributes[SEMCONV.attributes.patternId]).toBeUndefined();
    expect(pattern.attributes[SEMCONV.attributes.layerConfidence]).toBeUndefined();
    expect(pattern.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    const decomposition = harness.span(SEMCONV.spans.decomposition);
    expect(decomposition.attributes[SEMCONV.attributes.decompositionClauses]).toBeUndefined();
    expect(decomposition.attributes[SEMCONV.attributes.layerConfidence]).toBeUndefined();
    const template = harness.span(SEMCONV.spans.template);
    expect(template.attributes[SEMCONV.attributes.templateName]).toBeUndefined();
    expect(template.attributes[SEMCONV.attributes.layerConfidence]).toBeUndefined();
    expect(template.attributes[SEMCONV.attributes.templateUnfilledSlots]).toBeUndefined();
    const promptSpan = harness.span(SEMCONV.spans.promptEnrich);
    expect(promptSpan.attributes[SEMCONV.attributes.promptPhase]).toBe('initial');
    expect(promptSpan.attributes.pack).toBeUndefined();

    const resourceMetrics = await harness.collect();
    const point = findPoint(sumMetric(resourceMetrics, 'nl2spel.generations'), {
      [SEMCONV.attributes.strategy]: 'pattern',
      env: 'test',
    });
    expect(point.attributes['gen_ai.reserved']).toBeUndefined();
    expect(point.attributes['nl2spel.reserved']).toBeUndefined();
  });

  it('reports invalid validations without errors and diagnostics without a request id', async () => {
    const harness = createHarness({ logValidationFailures: true });
    const hook = harness.extensions.hooks![0]!;
    const context = contextFor('req-empty-errors');
    await hook.onEvent(
      {
        ...base('req-empty-errors'),
        type: 'generation.start',
        input: 'input',
        options: {
          offlineOnly: false,
          enableValidation: true,
          enableSelfCorrection: true,
          contextSchemaProvided: false,
        },
      },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-empty-errors'),
        type: 'validation.completed',
        attempt: 0,
        origin: 'candidate',
        expression: '#x',
        result: { valid: false, errors: [] } as never,
        durationMs: 4,
      },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-empty-errors'),
        type: 'generation.completed',
        expression: '#x',
        strategy: 'pattern',
        confidence: 0.5,
        latencyMs: 1,
      },
      context,
    );

    const validationSpan = harness.span(SEMCONV.spans.validation);
    expect(validationSpan.attributes).toMatchObject({
      [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      [SEMCONV.attributes.validationValid]: false,
      [SEMCONV.attributes.validationErrorCount]: 0,
    });
    expect(validationSpan.attributes[SEMCONV.attributes.validationErrorCodes]).toBeUndefined();
    const validationLog = harness
      .logs()
      .find((log) => log.eventName === SEMCONV.logs.validationFailure);
    expect(validationLog?.attributes).toMatchObject({
      [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      [SEMCONV.attributes.validationCode]: 'unknown',
    });
    const resourceMetrics = await harness.collect();
    expect(sumMetric(resourceMetrics, 'nl2spel.validation.failures')).toEqual([]);
    expect(
      findPoint(histogramMetric(resourceMetrics, 'nl2spel.validation.duration'), {
        [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      }).value.count,
    ).toBe(1);

    harness.extensions.onDiagnostic?.({ kind: 'internal', name: 'orphan', message: 'no request' });
    const orphanLog = harness.logs().find((log) => log.eventName === SEMCONV.logs.hookError);
    expect(orphanLog?.spanContext).toBeUndefined();
    expect(orphanLog?.attributes).toMatchObject({
      [SEMCONV.attributes.hookKind]: 'internal',
      [SEMCONV.attributes.hookName]: 'orphan',
    });
    expect(orphanLog?.attributes[SEMCONV.attributes.requestId]).toBeUndefined();
    const afterMetrics = await harness.collect();
    const orphanPoint = findPoint(sumMetric(afterMetrics, 'nl2spel.hook.errors'), {
      [SEMCONV.attributes.hookKind]: 'internal',
      [SEMCONV.attributes.hookName]: 'orphan',
    });
    expect(orphanPoint.value).toBe(1);
    expect(orphanPoint.attributes.env).toBeUndefined();
  });

  it('handles llm.call failures without errorType/model and refusals without a code', async () => {
    const harness = createHarness({ captureContent: true });
    const hook = harness.extensions.hooks![0]!;
    const context = contextFor('req-synth-fail');
    await hook.onEvent(
      {
        ...base('req-synth-fail'),
        type: 'generation.start',
        input: 'secret input',
        options: {
          offlineOnly: false,
          enableValidation: true,
          contextSchemaProvided: false,
        },
      },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-synth-fail'),
        type: 'llm.call',
        operationId: 'req-synth-fail:llm:2:p1',
        providerName: 'p1',
        model: 'm1',
        attempt: 2,
        durationMs: 5,
        success: false,
        prompt: {
          system: 'sys',
          user: 'secret prompt',
          contextSchema: { root: {}, variables: {}, beans: {}, types: {}, functions: {} },
          examples: [],
        } as never,
      },
      context,
    );
    await hook.onEvent(
      {
        ...base('req-synth-fail'),
        type: 'generation.failed',
        stage: 'route',
        error: { name: 'PlainFailure', message: 'no code' },
      },
      context,
    );

    const llmLog = harness.logs().find((log) => log.eventName === SEMCONV.logs.llmError);
    expect(llmLog?.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-synth-fail',
      [SEMCONV.genAi.providerName]: 'p1',
      [SEMCONV.genAi.requestModel]: 'm1',
      [SEMCONV.errors.errorType]: 'Error',
      [SEMCONV.attributes.llmAttempt]: 2,
      [SEMCONV.genAi.inputMessages]: JSON.stringify([{ role: 'user', content: 'secret prompt' }]),
    });

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.attributes).toMatchObject({
      [SEMCONV.attributes.input]: 'secret input',
      [SEMCONV.attributes.failureStage]: 'route',
      [SEMCONV.attributes.refusalCode]: 'PlainFailure',
      [SEMCONV.errors.errorType]: 'PlainFailure',
    });
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.status.message).toBe('no code');
    const refused = harness.logs().find((log) => log.eventName === SEMCONV.logs.refused);
    expect(refused?.attributes).toMatchObject({
      [SEMCONV.attributes.refusalCode]: 'PlainFailure',
      [SEMCONV.attributes.input]: 'secret input',
    });
    const resourceMetrics = await harness.collect();
    expect(
      findPoint(sumMetric(resourceMetrics, 'nl2spel.refusals'), {
        [SEMCONV.attributes.refusalCode]: 'PlainFailure',
      }).value,
    ).toBe(1);
  });
});

describe('LLM middleware edge cases', () => {
  it('creates a named client span with request model, content capture and metrics', async () => {
    const harness = createHarness({ captureContent: true });
    const middleware = harness.extensions.llmMiddleware![0]!;
    const prompt = {
      system: 'sys prompt',
      user: 'user prompt',
      contextSchema: { root: {}, variables: {}, beans: {}, types: {}, functions: {} },
      examples: [],
    } as never;
    const context: LLMCallContext = {
      requestId: 'req-direct',
      operationId: 'req-direct:llm:0:custom',
      attempt: 0,
      providerName: 'custom',
      model: 'deepseek-chat',
      prompt,
      generateOptions: { model: 'deepseek-chat' } as never,
    };
    let activeSpanId: string | undefined;
    const response = await middleware.wrap(async (receivedPrompt) => {
      expect(receivedPrompt).toBe(prompt);
      activeSpanId = trace.getActiveSpan()?.spanContext().spanId;
      return llmResponse('#x', 'custom', { model: 'deepseek-chat' });
    }, context);

    expect(response.text).toBe('#x');
    const chat = harness.span('chat deepseek-chat');
    expect(chat.kind).toBe(SpanKind.CLIENT);
    expect(activeSpanId).toBe(chat.spanContext().spanId);
    expect(chat.attributes).toMatchObject({
      [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
      [SEMCONV.genAi.providerName]: 'custom',
      [SEMCONV.genAi.requestModel]: 'deepseek-chat',
      [SEMCONV.genAi.responseModel]: 'deepseek-chat',
      [SEMCONV.genAi.inputTokens]: 100,
      [SEMCONV.genAi.outputTokens]: 20,
      [SEMCONV.genAi.finishReasons]: ['stop'],
      [SEMCONV.genAi.systemInstructions]: 'sys prompt',
      [SEMCONV.genAi.inputMessages]: JSON.stringify([{ role: 'user', content: 'user prompt' }]),
      [SEMCONV.genAi.outputMessages]: JSON.stringify([{ role: 'assistant', content: '#x' }]),
    });

    const resourceMetrics = await harness.collect();
    const durationPoint = findPoint(
      histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'),
      {
        [SEMCONV.genAi.providerName]: 'custom',
        [SEMCONV.genAi.requestModel]: 'deepseek-chat',
      },
    );
    expect(durationPoint.value.count).toBe(1);
    expect(durationPoint.attributes.env).toBeUndefined();
    const tokenPoints = histogramMetric(resourceMetrics, 'gen_ai.client.token.usage');
    expect(
      findPoint(tokenPoints, {
        [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeInput,
        [SEMCONV.genAi.requestModel]: 'deepseek-chat',
      }).value.sum,
    ).toBe(100);
    expect(
      findPoint(tokenPoints, {
        [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeOutput,
        [SEMCONV.genAi.requestModel]: 'deepseek-chat',
      }).value.sum,
    ).toBe(20);
  });

  it('tolerates responses without usage and records no token data', async () => {
    const harness = createHarness();
    const middleware = harness.extensions.llmMiddleware![0]!;
    const context: LLMCallContext = {
      requestId: 'req-no-usage',
      operationId: 'req-no-usage:llm:0:p',
      attempt: 0,
      providerName: 'p',
      model: 'no-usage-model',
      prompt: {
        system: 'sys',
        user: 'user',
        contextSchema: { root: {}, variables: {}, beans: {}, types: {}, functions: {} },
        examples: [],
      } as never,
      generateOptions: {},
    };
    const response = await middleware.wrap(async () => {
      const base = llmResponse('#x', 'p', { model: 'no-usage-model' });
      return { ...base, usage: undefined } as never;
    }, context);
    expect(response.text).toBe('#x');
    const chat = harness.span('chat no-usage-model');
    expect(chat.attributes[SEMCONV.genAi.inputTokens]).toBeUndefined();
    expect(chat.attributes[SEMCONV.genAi.outputTokens]).toBeUndefined();
    expect(chat.attributes[SEMCONV.genAi.inputMessages]).toBeUndefined();
    const resourceMetrics = await harness.collect();
    expect(histogramMetric(resourceMetrics, 'gen_ai.client.token.usage')).toEqual([]);
    expect(
      findPoint(histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'), {
        [SEMCONV.genAi.requestModel]: 'no-usage-model',
      }).attributes[SEMCONV.genAi.requestModel],
    ).toBe('no-usage-model');
  });

  it('normalizes non-Error and empty-name failures and preserves the thrown value', async () => {
    const harness = createHarness();
    const middleware = harness.extensions.llmMiddleware![0]!;
    const prompt = {
      system: 'sys',
      user: 'user',
      contextSchema: { root: {}, variables: {}, beans: {}, types: {}, functions: {} },
      examples: [],
    } as never;
    const baseContext: LLMCallContext = {
      requestId: 'req-errors',
      operationId: 'req-errors:llm:0:p',
      attempt: 0,
      providerName: 'p',
      prompt,
      generateOptions: {},
    };
    await expect(
      middleware.wrap(async () => {
        throw 'plain failure';
      }, baseContext),
    ).rejects.toBe('plain failure');
    const empty = new Error('empty failure');
    empty.name = '';
    empty.stack = '';
    await expect(
      middleware.wrap(async () => {
        throw empty;
      }, baseContext),
    ).rejects.toBe(empty);

    const chats = harness.spans('chat');
    expect(chats).toHaveLength(2);
    for (const chat of chats) {
      expect(chat.status.code).toBe(SpanStatusCode.ERROR);
      expect(chat.attributes[SEMCONV.errors.errorType]).toBe('Error');
    }
    const allExceptionAttributes = chats.flatMap((chat) =>
      chat.events
        .filter((event) => event.name === SEMCONV.events.clientOperationException)
        .map((event) => event.attributes),
    );
    expect(allExceptionAttributes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          [SEMCONV.errors.exceptionType]: 'Error',
          [SEMCONV.errors.exceptionMessage]: 'plain failure',
          [SEMCONV.errors.exceptionStacktrace]: '',
        }),
        expect.objectContaining({
          [SEMCONV.errors.exceptionType]: 'Error',
          [SEMCONV.errors.exceptionMessage]: 'empty failure',
          [SEMCONV.errors.exceptionStacktrace]: '',
        }),
      ]),
    );
    const resourceMetrics = await harness.collect();
    expect(
      findPoint(histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'), {
        [SEMCONV.errors.errorType]: 'Error',
      }).value.count,
    ).toBe(2);
    expect(histogramMetric(resourceMetrics, 'gen_ai.client.token.usage')).toEqual([]);
  });
});

describe('Custom instrumentation scope', () => {
  it('applies instrumentation name and version to spans, metrics and logs', async () => {
    const harness = createHarness({
      instrumentationName: 'custom-otel',
      instrumentationVersion: '9.9.9',
    });
    const engine = new NL2SpelEngine({ extensions: harness.extensions });
    await expect(
      engine.generate('zzz unknown', {
        offlineOnly: true,
        telemetry: { requestId: 'req-scope' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_OFFLINE_UNMATCHED' });
    const root = harness.span(SEMCONV.spans.generate);
    expect(root.instrumentationScope.name).toBe('custom-otel');
    expect(root.instrumentationScope.version).toBe('9.9.9');
    const refused = harness.logs().find((log) => log.eventName === SEMCONV.logs.refused);
    expect(refused?.instrumentationScope.name).toBe('custom-otel');
    expect(refused?.instrumentationScope.version).toBe('9.9.9');
    const resourceMetrics = await harness.collect();
    expect(resourceMetrics.scopeMetrics[0]?.scope.name).toBe('custom-otel');
    expect(resourceMetrics.scopeMetrics[0]?.scope.version).toBe('9.9.9');
    expect(metric(resourceMetrics, 'nl2spel.refusals')).toBeDefined();
  });

  it('creates a working configuration without any registered OTel provider', async () => {
    const extensions = createOtelExtensions();
    expect(extensions.hooks).toHaveLength(1);
    expect(extensions.llmMiddleware).toHaveLength(1);
    expect(extensions.onDiagnostic).toBeTypeOf('function');
    await extensions.hooks![0]!.onEvent(
      {
        ...base('req-noop'),
        type: 'generation.start',
        input: 'x',
        options: { offlineOnly: false, enableValidation: true, contextSchemaProvided: false },
      },
      contextFor('req-noop'),
    );
    await extensions.hooks![0]!.onEvent(
      {
        ...base('req-noop'),
        type: 'generation.completed',
        expression: '#x',
        strategy: 'pattern',
        confidence: 1,
        latencyMs: 1,
      },
      contextFor('req-noop'),
    );
    extensions.onDiagnostic?.({ kind: 'hook', name: 'noop', message: 'no provider' });
  });
});
