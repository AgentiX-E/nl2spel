import { describe, it, expect } from 'vitest';
import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import type { ExtensionConfig, PromptEnricher, PromptPatch } from '@agentix-e/nl2spel';
import {
  GEN_AI_DURATION_BUCKETS,
  GEN_AI_TOKEN_BUCKETS,
  OTEL_PACKAGE_VERSION,
  SEMCONV,
} from '../index.js';
import {
  ORDER_SCHEMA,
  STRICT_SCHEMA,
  createHarness,
  findPoint,
  histogramMetric,
  metric,
  scriptedProvider,
  sumMetric,
} from './test-utils.js';
import type { TelemetryHarness } from './test-utils.js';

function engineWith(harness: TelemetryHarness, config: Record<string, unknown>) {
  return new NL2SpelEngine({ extensions: harness.extensions, ...config });
}

function traceActiveSpanId(): string | undefined {
  return trace.getActiveSpan()?.spanContext().spanId;
}

describe('OpenTelemetry traces for offline generation', () => {
  it('emits a root span, child validation and pattern spans, and generation metrics', async () => {
    const harness = createHarness();
    const engine = engineWith(harness, {});
    const result = await engine.generate('金额大于1000', {
      contextSchema: ORDER_SCHEMA,
      telemetry: {
        requestId: 'req-otel-pattern',
        attributes: { tenant: 'acme', region_label: 'primary' },
        dimensions: { env: 'test', region: 'eu' },
      },
    });
    expect(result.strategy).toBe('pattern');

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.kind).toBe(SpanKind.INTERNAL);
    expect(root.status.code).toBe(SpanStatusCode.OK);
    expect(root.instrumentationScope.name).toBe('@agentix-e/nl2spel-otel');
    expect(root.instrumentationScope.version).toBe(OTEL_PACKAGE_VERSION);
    expect(root.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-otel-pattern',
      [SEMCONV.attributes.validationEnabled]: true,
      [SEMCONV.attributes.selfCorrectionEnabled]: false,
      [SEMCONV.attributes.offlineOnly]: false,
      [SEMCONV.attributes.strategy]: 'pattern',
      [SEMCONV.attributes.confidence]: result.confidence,
      [SEMCONV.attributes.success]: true,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeCompleted,
      tenant: 'acme',
      region_label: 'primary',
    });
    expect(root.attributes[SEMCONV.attributes.input]).toBeUndefined();
    expect(root.attributes[SEMCONV.attributes.expression]).toBeUndefined();

    const validation = harness.span(SEMCONV.spans.validation);
    const pattern = harness.span(SEMCONV.spans.pattern);
    expect(validation.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(pattern.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(validation.kind).toBe(SpanKind.INTERNAL);
    expect(validation.attributes).toMatchObject({
      [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      [SEMCONV.attributes.validationOrigin]: 'candidate',
      [SEMCONV.attributes.validationAttempt]: 0,
      [SEMCONV.attributes.validationValid]: true,
      [SEMCONV.attributes.validationErrorCount]: 0,
    });
    expect(validation.attributes[SEMCONV.attributes.validationErrorCodes]).toBeUndefined();
    expect(pattern.attributes).toMatchObject({
      [SEMCONV.attributes.matched]: true,
      [SEMCONV.attributes.accepted]: true,
      [SEMCONV.attributes.patternId]: 'CN-CMP-GT',
      [SEMCONV.attributes.layerConfidence]: result.confidence,
    });

    const resourceMetrics = await harness.collect();
    const scopes = resourceMetrics.scopeMetrics;
    expect(scopes[0]?.scope.name).toBe('@agentix-e/nl2spel-otel');
    expect(scopes[0]?.scope.version).toBe(OTEL_PACKAGE_VERSION);

    const generationPoints = sumMetric(resourceMetrics, 'nl2spel.generations');
    const generationPoint = findPoint(generationPoints, {
      [SEMCONV.attributes.strategy]: 'pattern',
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeCompleted,
      env: 'test',
      region: 'eu',
    });
    expect(generationPoint.value).toBe(1);
    expect(metric(resourceMetrics, 'nl2spel.generations')?.descriptor.unit).toBe('{generation}');

    const durationPoints = histogramMetric(resourceMetrics, 'nl2spel.generation.duration');
    const durationPoint = findPoint(durationPoints, {
      [SEMCONV.attributes.strategy]: 'pattern',
      env: 'test',
      region: 'eu',
    });
    expect(durationPoint.value.count).toBe(1);
    expect(metric(resourceMetrics, 'nl2spel.generation.duration')?.descriptor.unit).toBe('s');

    const validationPoints = histogramMetric(resourceMetrics, 'nl2spel.validation.duration');
    const validationPoint = findPoint(validationPoints, {
      [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      env: 'test',
      region: 'eu',
    });
    expect(validationPoint.value.count).toBe(1);
    expect(sumMetric(resourceMetrics, 'nl2spel.validation.failures')).toEqual([]);
    expect(histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration')).toEqual([]);
    expect(harness.logs()).toEqual([]);
  });

  it('maps template and decomposition layer events to child spans', async () => {
    const templateHarness = createHarness();
    const templateEngine = engineWith(templateHarness, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 0.1,
    });
    const templateResult = await templateEngine.generate('金额大于1000', {
      contextSchema: ORDER_SCHEMA,
      minConfidence: 0.1,
      telemetry: { requestId: 'req-otel-template' },
    });
    expect(templateResult.strategy).toBe('template');
    const templateSpan = templateHarness.span(SEMCONV.spans.template);
    expect(templateSpan.attributes).toMatchObject({
      [SEMCONV.attributes.matched]: true,
      [SEMCONV.attributes.accepted]: true,
      [SEMCONV.attributes.templateName]: 'COMPARISON-SIMPLE',
      [SEMCONV.attributes.templateUnfilledSlots]: 0,
      [SEMCONV.attributes.layerConfidence]: templateResult.confidence,
    });
    const templateRejected = templateHarness.span(SEMCONV.spans.pattern);
    expect(templateRejected.attributes).toMatchObject({
      [SEMCONV.attributes.matched]: true,
      [SEMCONV.attributes.accepted]: false,
      [SEMCONV.attributes.patternId]: 'CN-CMP-GT',
      [SEMCONV.attributes.layerConfidence]: 0.95,
    });
    const templateRoot = templateHarness.span(SEMCONV.spans.generate);
    expect(templateRoot.attributes[SEMCONV.attributes.strategy]).toBe('template');

    const decompositionHarness = createHarness();
    const decompositionEngine = engineWith(decompositionHarness, {});
    const decompositionResult = await decompositionEngine.generate('金额大于1000且金额小于5000', {
      contextSchema: ORDER_SCHEMA,
      telemetry: { requestId: 'req-otel-decomposition' },
    });
    expect(decompositionResult.strategy).toBe('pattern');
    const decompositionSpan = decompositionHarness.span(SEMCONV.spans.decomposition);
    expect(decompositionSpan.attributes).toMatchObject({
      [SEMCONV.attributes.decompositionCompound]: true,
      [SEMCONV.attributes.accepted]: true,
      [SEMCONV.attributes.decompositionClauses]: 2,
      [SEMCONV.attributes.layerConfidence]: 0.95,
    });
    const decompositionRoot = decompositionHarness.span(SEMCONV.spans.generate);
    expect(decompositionRoot.attributes[SEMCONV.attributes.strategy]).toBe('pattern');
  });
});

describe('OpenTelemetry traces for LLM generation', () => {
  it('records self-correction, enrichment, provider calls and GenAI metrics', async () => {
    const harness = createHarness();
    const memory: PromptEnricher = {
      name: 'memory',
      enrich: (context): PromptPatch => ({
        append: `REF-${context.phase}-${context.attempt}`,
        attributes: { pack: `p-${context.attempt}` },
      }),
    };
    const broken: PromptEnricher = {
      name: 'broken',
      enrich: () => {
        throw new Error('enricher exploded');
      },
    };
    const extensions: ExtensionConfig = {
      ...harness.extensions,
      promptEnrichers: [memory, broken],
    };

    const observedSpanIds: string[] = [];
    const propagating = scriptedProvider(
      'fake',
      ['#order.amount >', '#order.amount > 1000'],
      () => {
        observedSpanIds.push(traceActiveSpanId() ?? 'missing');
      },
    );
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions,
    });
    engine.registerProvider(propagating);
    const result = await engine.generate('请帮我判断订单金额是否符合条件', {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: true,
      telemetry: {
        requestId: 'req-otel-llm',
        attributes: { tenant: 'acme' },
        dimensions: { env: 'prod' },
      },
    });
    expect(result.strategy).toBe('llm-api');
    expect(result.expression).toBe('#order.amount > 1000');

    const chatSpans = harness.spans('chat');
    expect(chatSpans).toHaveLength(2);
    const root = harness.span(SEMCONV.spans.generate);
    for (const chat of chatSpans) {
      expect(chat.kind).toBe(SpanKind.CLIENT);
      expect(chat.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
      expect(chat.attributes).toMatchObject({
        [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
        [SEMCONV.genAi.providerName]: 'fake',
        [SEMCONV.genAi.responseModel]: 'model-a',
        [SEMCONV.genAi.inputTokens]: 100,
        [SEMCONV.genAi.outputTokens]: 20,
        [SEMCONV.genAi.finishReasons]: ['stop'],
      });
      expect(chat.attributes[SEMCONV.genAi.requestModel]).toBeUndefined();
      expect(chat.attributes[SEMCONV.genAi.inputMessages]).toBeUndefined();
      expect(chat.attributes[SEMCONV.genAi.outputMessages]).toBeUndefined();
      expect(chat.attributes[SEMCONV.genAi.systemInstructions]).toBeUndefined();
    }
    // The provider runs inside the OTel context of the chat span.
    expect(observedSpanIds).toEqual(chatSpans.map((chat) => chat.spanContext().spanId));

    const validationSpans = harness.spans(SEMCONV.spans.validation);
    expect(validationSpans).toHaveLength(2);
    const failedValidation = validationSpans.find(
      (span) => span.attributes[SEMCONV.attributes.validationValid] === false,
    )!;
    const validValidation = validationSpans.find(
      (span) => span.attributes[SEMCONV.attributes.validationValid] === true,
    )!;
    expect(failedValidation.attributes).toMatchObject({
      [SEMCONV.attributes.validationOrigin]: 'initial',
      [SEMCONV.attributes.validationAttempt]: 0,
      [SEMCONV.attributes.validationErrorCount]: 1,
      [SEMCONV.attributes.validationStage]: 'final',
    });
    expect(failedValidation.attributes[SEMCONV.attributes.validationErrorCodes]).toEqual([
      'FINAL-TRUNCATED',
    ]);
    expect(validValidation.attributes).toMatchObject({
      [SEMCONV.attributes.validationOrigin]: 'correction',
      [SEMCONV.attributes.validationAttempt]: 1,
      [SEMCONV.attributes.validationErrorCount]: 0,
      [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
    });
    expect(validValidation.attributes[SEMCONV.attributes.validationErrorCodes]).toBeUndefined();

    const selfCorrection = harness.span(SEMCONV.spans.selfCorrection);
    expect(selfCorrection.attributes).toMatchObject({
      [SEMCONV.attributes.selfCorrectionAttempts]: 1,
      [SEMCONV.attributes.selfCorrectionCorrected]: true,
    });

    const promptSpans = harness
      .spans(SEMCONV.spans.promptEnrich)
      .sort(
        (left, right) =>
          (left.attributes[SEMCONV.attributes.promptAttempt] as number) -
          (right.attributes[SEMCONV.attributes.promptAttempt] as number),
      );
    expect(promptSpans).toHaveLength(2);
    expect(promptSpans[0]?.attributes).toMatchObject({
      [SEMCONV.attributes.promptPhase]: 'initial',
      [SEMCONV.attributes.promptAttempt]: 0,
      [SEMCONV.attributes.promptEnrichers]: ['memory'],
      [SEMCONV.attributes.promptAppendedChars]: 'REF-initial-0'.length,
      [SEMCONV.attributes.promptSkipped]: ['broken:error'],
      pack: 'p-0',
    });
    expect(promptSpans[1]?.attributes).toMatchObject({
      [SEMCONV.attributes.promptPhase]: 'correction',
      [SEMCONV.attributes.promptAttempt]: 1,
      [SEMCONV.attributes.promptEnrichers]: ['memory'],
      [SEMCONV.attributes.promptSkipped]: ['broken:error'],
      pack: 'p-1',
    });

    expect(root.attributes).toMatchObject({
      [SEMCONV.attributes.strategy]: 'llm-api',
      [SEMCONV.attributes.confidence]: 0.8,
      [SEMCONV.attributes.success]: true,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeCompleted,
      [SEMCONV.attributes.selfCorrectionEnabled]: true,
      [SEMCONV.attributes.llmProviderCount]: 1,
      [SEMCONV.attributes.llmProviders]: ['fake'],
      tenant: 'acme',
      pack: 'p-1',
    });

    const resourceMetrics = await harness.collect();
    const operationDurations = histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration');
    expect(metric(resourceMetrics, 'gen_ai.client.operation.duration')?.descriptor.unit).toBe('s');
    const operationPoint = findPoint(operationDurations, {
      [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
      [SEMCONV.genAi.providerName]: 'fake',
      [SEMCONV.genAi.requestModel]: 'model-a',
      env: 'prod',
    });
    expect(operationPoint.value.count).toBe(2);
    expect(operationPoint.value.buckets.boundaries).toEqual([...GEN_AI_DURATION_BUCKETS]);
    expect(operationPoint.attributes.pack).toBeUndefined();

    const tokenPoints = histogramMetric(resourceMetrics, 'gen_ai.client.token.usage');
    expect(metric(resourceMetrics, 'gen_ai.client.token.usage')?.descriptor.unit).toBe('{token}');
    const inputTokens = findPoint(tokenPoints, {
      [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeInput,
      env: 'prod',
    });
    const outputTokens = findPoint(tokenPoints, {
      [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeOutput,
      env: 'prod',
    });
    expect(inputTokens.value.sum).toBe(200);
    expect(inputTokens.value.count).toBe(2);
    expect(inputTokens.value.buckets.boundaries).toEqual([...GEN_AI_TOKEN_BUCKETS]);
    expect(outputTokens.value.sum).toBe(40);
    expect(inputTokens.attributes).toMatchObject({
      [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
      [SEMCONV.genAi.providerName]: 'fake',
      [SEMCONV.genAi.requestModel]: 'model-a',
    });

    const failurePoints = sumMetric(resourceMetrics, 'nl2spel.validation.failures');
    expect(failurePoints).toHaveLength(1);
    expect(failurePoints[0]?.value).toBe(1);
    expect(failurePoints[0]?.attributes).toMatchObject({
      [SEMCONV.attributes.validationStage]: 'final',
      [SEMCONV.attributes.validationCode]: 'FINAL-TRUNCATED',
      [SEMCONV.attributes.validationOrigin]: 'initial',
      env: 'prod',
    });

    const selfCorrectionPoints = histogramMetric(
      resourceMetrics,
      'nl2spel.self_correction.attempts',
    );
    const selfCorrectionPoint = findPoint(selfCorrectionPoints, {
      [SEMCONV.attributes.strategy]: SEMCONV.values.strategyLlmApi,
      env: 'prod',
    });
    expect(selfCorrectionPoint.value.count).toBe(1);
    expect(selfCorrectionPoint.value.sum).toBe(1);

    const validationDurationPoints = histogramMetric(
      resourceMetrics,
      'nl2spel.validation.duration',
    );
    expect(
      findPoint(validationDurationPoints, {
        [SEMCONV.attributes.validationStage]: SEMCONV.values.validationAllStages,
      }).value.count,
    ).toBe(1);

    const generationPoint = findPoint(sumMetric(resourceMetrics, 'nl2spel.generations'), {
      [SEMCONV.attributes.strategy]: 'llm-api',
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeCompleted,
      env: 'prod',
    });
    expect(generationPoint.value).toBe(1);

    // The broken enricher is reported through diagnostics.
    const hookLogs = harness.logs().filter((log) => log.eventName === SEMCONV.logs.hookError);
    expect(hookLogs).toHaveLength(2);
    for (const hookLog of hookLogs) {
      expect(hookLog.severityNumber).toBe(13);
      expect(hookLog.severityText).toBe('WARN');
      expect(hookLog.attributes).toMatchObject({
        [SEMCONV.attributes.requestId]: 'req-otel-llm',
        [SEMCONV.attributes.hookKind]: 'enricher',
        [SEMCONV.attributes.hookName]: 'broken',
        tenant: 'acme',
      });
      expect(hookLog.spanContext?.traceId).toBe(root.spanContext().traceId);
    }
    const hookErrorPoints = sumMetric(resourceMetrics, 'nl2spel.hook.errors');
    const hookErrorPoint = findPoint(hookErrorPoints, {
      [SEMCONV.attributes.hookKind]: 'enricher',
      [SEMCONV.attributes.hookName]: 'broken',
      env: 'prod',
    });
    expect(hookErrorPoint.value).toBe(2);
    expect(harness.logs().filter((log) => log.eventName !== SEMCONV.logs.hookError)).toEqual([]);
  });

  it('applies dimensionAllowlist to metrics only', async () => {
    const harness = createHarness({ dimensionAllowlist: ['env'] });
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: harness.extensions,
    });
    engine.registerProvider(scriptedProvider('fake', ['#order.amount > 1000']));
    await engine.generate('请帮我判断订单金额是否符合条件', {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: false,
      telemetry: {
        requestId: 'req-allowlist',
        attributes: { tenant: 'acme', region: 'eu' },
        dimensions: { env: 'prod', region: 'eu' },
      },
    });
    const resourceMetrics = await harness.collect();
    const generationPoints = sumMetric(resourceMetrics, 'nl2spel.generations');
    const point = findPoint(generationPoints, {
      [SEMCONV.attributes.strategy]: 'llm-api',
      env: 'prod',
    });
    expect(point.attributes.region).toBeUndefined();
    const chat = harness.span('chat');
    expect(chat.attributes.tenant).toBe('acme');
    expect(chat.attributes.region).toBe('eu');
    const operationPoint = findPoint(
      histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'),
      {
        [SEMCONV.genAi.providerName]: 'fake',
        env: 'prod',
      },
    );
    expect(operationPoint.attributes.region).toBeUndefined();
  });

  it('records provider failures, exception events and error logs while falling back', async () => {
    const harness = createHarness();
    const error = new Error('provider exploded');
    error.stack = 'x'.repeat(5000);
    const failing = scriptedProvider('broken-provider', [error]);
    const working = scriptedProvider('working-provider', ['#order.amount > 1000']);
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: harness.extensions,
    });
    engine.registerProvider(failing);
    engine.registerProvider(working);
    const result = await engine.generate('请帮我判断订单金额是否符合条件', {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: false,
      telemetry: { requestId: 'req-otel-fallback', attributes: { tenant: 'acme' } },
    });
    expect(result.strategy).toBe('llm-api');
    expect(working.calls).toHaveLength(1);

    const chatSpans = harness.spans('chat');
    expect(chatSpans).toHaveLength(2);
    const failedChat = chatSpans.find(
      (span) => span.attributes[SEMCONV.errors.errorType] === 'Error',
    )!;
    const successChat = chatSpans.find((span) => span.attributes[SEMCONV.genAi.responseModel]);
    expect(successChat).toBeDefined();
    expect(failedChat.status.code).toBe(SpanStatusCode.ERROR);
    expect(failedChat.attributes[SEMCONV.genAi.providerName]).toBe('broken-provider');
    const exceptionEvents = failedChat.events.filter(
      (event) => event.name === SEMCONV.events.clientOperationException,
    );
    expect(exceptionEvents).toHaveLength(1);
    const exceptionAttributes = exceptionEvents[0]?.attributes ?? {};
    expect(exceptionAttributes[SEMCONV.errors.exceptionType]).toBe('Error');
    expect(exceptionAttributes[SEMCONV.errors.exceptionMessage]).toBe('provider exploded');
    expect(String(exceptionAttributes[SEMCONV.errors.exceptionStacktrace])).toHaveLength(4096);
    expect(successChat!.status.code).toBe(SpanStatusCode.OK);

    const errorLogs = harness.logs().filter((log) => log.eventName === SEMCONV.logs.llmError);
    expect(errorLogs).toHaveLength(1);
    const errorLog = errorLogs[0]!;
    expect(errorLog.severityNumber).toBe(17);
    expect(errorLog.severityText).toBe('ERROR');
    expect(errorLog.body).toBe('LLM call failed');
    const root = harness.span(SEMCONV.spans.generate);
    expect(errorLog.spanContext?.traceId).toBe(root.spanContext().traceId);
    expect(errorLog.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-otel-fallback',
      [SEMCONV.genAi.providerName]: 'broken-provider',
      [SEMCONV.errors.errorType]: 'Error',
      [SEMCONV.attributes.llmAttempt]: 0,
      tenant: 'acme',
    });

    const resourceMetrics = await harness.collect();
    const failurePoint = findPoint(
      histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'),
      {
        [SEMCONV.genAi.providerName]: 'broken-provider',
        [SEMCONV.errors.errorType]: 'Error',
      },
    );
    expect(failurePoint.value.count).toBe(1);
    expect(failurePoint.attributes[SEMCONV.genAi.requestModel]).toBeUndefined();
    const inputTokens = findPoint(histogramMetric(resourceMetrics, 'gen_ai.client.token.usage'), {
      [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeInput,
    });
    expect(inputTokens.value.sum).toBe(100);
    const operationPoint = findPoint(
      histogramMetric(resourceMetrics, 'gen_ai.client.operation.duration'),
      {
        [SEMCONV.genAi.providerName]: 'working-provider',
      },
    );
    expect(operationPoint.value.count).toBe(1);
    expect(operationPoint.attributes[SEMCONV.errors.errorType]).toBeUndefined();
  });
});

describe('OpenTelemetry refusals, validation logs and diagnostics', () => {
  it('records an offline refusal with error span, log, metrics and no host content', async () => {
    const harness = createHarness();
    const engine = engineWith(harness, {});
    await expect(
      engine.generate('zzz unknown phrase', {
        offlineOnly: true,
        telemetry: {
          requestId: 'req-otel-refused',
          attributes: { tenant: 'acme' },
          dimensions: { env: 'prod' },
        },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_OFFLINE_UNMATCHED' });

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.status.code).toBe(SpanStatusCode.ERROR);
    expect(root.attributes).toMatchObject({
      [SEMCONV.attributes.success]: false,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeFailed,
      [SEMCONV.attributes.failureStage]: 'offline',
      [SEMCONV.attributes.refusalCode]: 'NL2SPEL_OFFLINE_UNMATCHED',
      [SEMCONV.errors.errorType]: 'NL2SPEL_OFFLINE_UNMATCHED',
      tenant: 'acme',
    });
    expect(root.attributes[SEMCONV.attributes.input]).toBeUndefined();
    expect(root.status.message).toBeUndefined();
    expect(harness.spans(SEMCONV.spans.pattern)).toHaveLength(1);
    expect(harness.spans(SEMCONV.spans.template)).toHaveLength(1);
    const templateSpan = harness.spans(SEMCONV.spans.template)[0]!;
    expect(templateSpan.attributes[SEMCONV.attributes.templateName]).toBeUndefined();
    expect(templateSpan.attributes[SEMCONV.attributes.layerConfidence]).toBeUndefined();

    const refusedLogs = harness.logs().filter((log) => log.eventName === SEMCONV.logs.refused);
    expect(refusedLogs).toHaveLength(1);
    const refused = refusedLogs[0]!;
    expect(refused.severityNumber).toBe(13);
    expect(refused.severityText).toBe('WARN');
    expect(refused.body).toBe('Generation refused');
    expect(refused.spanContext?.traceId).toBe(root.spanContext().traceId);
    expect(refused.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-otel-refused',
      [SEMCONV.attributes.refusalCode]: 'NL2SPEL_OFFLINE_UNMATCHED',
      [SEMCONV.attributes.failureStage]: 'offline',
      [SEMCONV.errors.errorType]: 'NL2SPEL_OFFLINE_UNMATCHED',
      tenant: 'acme',
    });
    expect(refused.attributes[SEMCONV.attributes.input]).toBeUndefined();

    const resourceMetrics = await harness.collect();
    const refusalPoint = findPoint(sumMetric(resourceMetrics, 'nl2spel.refusals'), {
      [SEMCONV.attributes.refusalCode]: 'NL2SPEL_OFFLINE_UNMATCHED',
      env: 'prod',
    });
    expect(refusalPoint.value).toBe(1);
    expect(metric(resourceMetrics, 'nl2spel.refusals')?.descriptor.unit).toBe('{refusal}');
    const generationPoint = findPoint(sumMetric(resourceMetrics, 'nl2spel.generations'), {
      [SEMCONV.attributes.strategy]: SEMCONV.values.strategyNone,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeFailed,
      env: 'prod',
    });
    expect(generationPoint.value).toBe(1);
    expect(
      findPoint(histogramMetric(resourceMetrics, 'nl2spel.generation.duration'), {
        [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeFailed,
      }).value.count,
    ).toBe(1);
  });

  it('logs failed validations only when logValidationFailures is enabled', async () => {
    const quiet = createHarness();
    const quietEngine = engineWith(quiet, {});
    await expect(
      quietEngine.generate('金额大于1000', {
        contextSchema: STRICT_SCHEMA,
        telemetry: { requestId: 'req-quiet' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_NO_PROVIDER' });
    expect(quiet.logs().filter((log) => log.eventName === SEMCONV.logs.validationFailure)).toEqual(
      [],
    );
    const quietValidation = quiet.span(SEMCONV.spans.validation);
    expect(quietValidation.attributes).toMatchObject({
      [SEMCONV.attributes.validationValid]: false,
      [SEMCONV.attributes.validationStage]: 'context',
      [SEMCONV.attributes.validationErrorCodes]: ['CTX-UNKNOWN_REF'],
      [SEMCONV.attributes.validationOrigin]: 'candidate',
    });

    const harness = createHarness({ logValidationFailures: true });
    const engine = engineWith(harness, {});
    await expect(
      engine.generate('金额大于1000', {
        contextSchema: STRICT_SCHEMA,
        telemetry: {
          requestId: 'req-validation-log',
          attributes: { tenant: 'acme' },
          dimensions: { env: 'prod' },
        },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_NO_PROVIDER' });

    const validationLogs = harness
      .logs()
      .filter((log) => log.eventName === SEMCONV.logs.validationFailure);
    expect(validationLogs).toHaveLength(1);
    const validationLog = validationLogs[0]!;
    expect(validationLog.severityNumber).toBe(13);
    expect(validationLog.severityText).toBe('WARN');
    expect(validationLog.body).toBe('Validation failed');
    const root = harness.span(SEMCONV.spans.generate);
    expect(validationLog.spanContext?.traceId).toBe(root.spanContext().traceId);
    expect(validationLog.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-validation-log',
      [SEMCONV.attributes.validationStage]: 'context',
      [SEMCONV.attributes.validationCode]: 'CTX-UNKNOWN_REF',
      [SEMCONV.attributes.validationOrigin]: 'candidate',
      [SEMCONV.attributes.validationAttempt]: 0,
      tenant: 'acme',
    });
    expect(validationLog.attributes[SEMCONV.attributes.expression]).toBeUndefined();

    const refusedLogs = harness.logs().filter((log) => log.eventName === SEMCONV.logs.refused);
    expect(refusedLogs).toHaveLength(1);
    expect(refusedLogs[0]?.attributes).toMatchObject({
      [SEMCONV.attributes.refusalCode]: 'NL2SPEL_NO_PROVIDER',
      [SEMCONV.attributes.failureStage]: 'route',
    });
    expect(refusedLogs[0]?.attributes[SEMCONV.attributes.input]).toBeUndefined();

    // Rejected pattern and template spans carry their details.
    expect(harness.span(SEMCONV.spans.pattern).attributes).toMatchObject({
      [SEMCONV.attributes.matched]: true,
      [SEMCONV.attributes.accepted]: false,
      [SEMCONV.attributes.patternId]: 'CN-CMP-GT',
      [SEMCONV.attributes.layerConfidence]: 0.95,
    });
    expect(harness.span(SEMCONV.spans.template).attributes).toMatchObject({
      [SEMCONV.attributes.matched]: true,
      [SEMCONV.attributes.accepted]: false,
    });

    const resourceMetrics = await harness.collect();
    const failurePoint = findPoint(sumMetric(resourceMetrics, 'nl2spel.validation.failures'), {
      [SEMCONV.attributes.validationCode]: 'CTX-UNKNOWN_REF',
      env: 'prod',
    });
    expect(failurePoint.value).toBe(1);
    expect(failurePoint.attributes[SEMCONV.attributes.validationOrigin]).toBe('candidate');
    expect(failurePoint.attributes[SEMCONV.attributes.validationStage]).toBe('context');
  });

  it('reports low-confidence refusals at the finalize stage', async () => {
    const harness = createHarness();
    const engine = engineWith(harness, {
      patternMinConfidence: 1.1,
      templateMinConfidence: 0.1,
    });
    await expect(
      engine.generate('金额大于1000', {
        contextSchema: ORDER_SCHEMA,
        telemetry: { requestId: 'req-low-confidence' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_LOW_CONFIDENCE' });
    const root = harness.span(SEMCONV.spans.generate);
    expect(root.attributes).toMatchObject({
      [SEMCONV.attributes.failureStage]: 'finalize',
      [SEMCONV.attributes.refusalCode]: 'NL2SPEL_LOW_CONFIDENCE',
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeFailed,
    });
    const templateSpan = harness.span(SEMCONV.spans.template);
    expect(templateSpan.attributes[SEMCONV.attributes.accepted]).toBe(true);
  });

  it('reports session-level telemetry diagnostics without a root span context', async () => {
    const harness = createHarness();
    const engine = new NL2SpelEngine({
      extensions: harness.extensions,
      telemetry: { attributes: { 'nl2spel.reserved': 'x' }, dimensions: { env: 'prod' } },
    });
    await engine.generate('金额大于1000', {
      contextSchema: ORDER_SCHEMA,
      telemetry: { requestId: 'req-diag-session' },
    });
    const diagnosticLogs = harness.logs().filter((log) => log.eventName === SEMCONV.logs.hookError);
    expect(diagnosticLogs).toHaveLength(1);
    const diagnosticLog = diagnosticLogs[0]!;
    expect(diagnosticLog.severityNumber).toBe(13);
    expect(diagnosticLog.severityText).toBe('WARN');
    expect(diagnosticLog.body).toBe('Extension diagnostic');
    expect(diagnosticLog.spanContext).toBeUndefined();
    expect(diagnosticLog.attributes).toMatchObject({
      [SEMCONV.attributes.requestId]: 'req-diag-session',
      [SEMCONV.attributes.hookKind]: 'telemetry',
      [SEMCONV.attributes.hookName]: 'attributes.nl2spel.reserved',
    });
    expect(diagnosticLog.attributes[SEMCONV.attributes.input]).toBeUndefined();
    const resourceMetrics = await harness.collect();
    const hookErrorPoint = findPoint(sumMetric(resourceMetrics, 'nl2spel.hook.errors'), {
      [SEMCONV.attributes.hookKind]: 'telemetry',
      [SEMCONV.attributes.hookName]: 'attributes.nl2spel.reserved',
    });
    expect(hookErrorPoint.value).toBe(1);
    expect(Object.keys(hookErrorPoint.attributes).sort()).toEqual(
      [SEMCONV.attributes.hookKind, SEMCONV.attributes.hookName].sort(),
    );
  });
});
