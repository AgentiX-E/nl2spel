import { context as otelContext, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import type { Attributes, Context, Span, Tracer } from '@opentelemetry/api';
import type { LogAttributes } from '@opentelemetry/api-logs';
import type {
  ExtensionConfig,
  ExtensionDiagnostic,
  GenerationContext,
  GenerationEvent,
  GenerationHooks,
  LLMCallContext,
  LLMCallMiddleware,
  LLMGenerateOptions,
  LLMPrompt,
  LLMResponse,
  ResolvedTelemetry,
  TelemetryValue,
} from '@agentix-e/nl2spel';
import { hostAttributes, toHrTime } from './attributes.js';
import { OtelLogs } from './logs.js';
import { OtelMetrics } from './metrics.js';
import type { OtelExtensionOptions, ResolvedOtelOptions } from './options.js';
import { resolveOtelOptions } from './options.js';
import { SEMCONV } from './semconv.js';

/** Max bytes retained for exception messages and stack traces on span events. */
const MAX_EXCEPTION_ATTRIBUTE_LENGTH = 4096;

interface GenerationState {
  readonly rootSpan: Span;
  readonly rootContext: Context;
  readonly telemetry: ResolvedTelemetry;
  readonly startedAt: number;
  logAttributes: Record<string, TelemetryValue>;
  input: string;
}

/**
 * OpenTelemetry implementation of the core observation contracts: lifecycle
 * hooks map generation events to spans, metrics and logs; LLM middleware maps
 * provider calls to GenAI client spans and histograms while propagating the
 * span context to the provider.
 */
export class OtelAdapter implements GenerationHooks, LLMCallMiddleware {
  public readonly name = 'nl2spel-otel';

  private readonly states = new Map<string, GenerationState>();

  constructor(
    private readonly options: ResolvedOtelOptions,
    private readonly metrics: OtelMetrics,
    private readonly logs: OtelLogs,
    private readonly tracer: Tracer,
  ) {}

  // ============================================================
  // Lifecycle hooks
  // ============================================================

  public async onEvent(
    event: GenerationEvent,
    generationContext: GenerationContext,
  ): Promise<void> {
    switch (event.type) {
      case 'generation.start':
        this.handleGenerationStart(event, generationContext);
        return;
      case 'layer.pattern':
        this.handleLayerPattern(event.requestId, event, generationContext);
        return;
      case 'layer.decomposition':
        this.handleLayerDecomposition(event.requestId, event, generationContext);
        return;
      case 'layer.template':
        this.handleLayerTemplate(event.requestId, event, generationContext);
        return;
      case 'layer.llm':
        this.handleLayerLlm(event.requestId, event, generationContext);
        return;
      case 'validation.completed':
        this.handleValidationCompleted(event.requestId, event, generationContext);
        return;
      case 'prompt.enriched':
        this.handlePromptEnriched(event.requestId, event, generationContext);
        return;
      case 'self-correction.completed':
        this.handleSelfCorrectionCompleted(event.requestId, event, generationContext);
        return;
      case 'llm.call':
        this.handleLlmCall(event.requestId, event, generationContext);
        return;
      case 'generation.completed':
        this.handleGenerationCompleted(event.requestId, event, generationContext);
        return;
      case 'generation.failed':
        this.handleGenerationFailed(event.requestId, event, generationContext);
        return;
    }
  }

  private handleGenerationStart(
    event: Extract<GenerationEvent, { type: 'generation.start' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.createState(event.requestId, generationContext);
    state.input = event.input;
    const attributes: Attributes = {
      [SEMCONV.attributes.validationEnabled]: event.options.enableValidation,
      [SEMCONV.attributes.selfCorrectionEnabled]: event.options.enableSelfCorrection ?? false,
      [SEMCONV.attributes.offlineOnly]: event.options.offlineOnly,
    };
    if (this.options.captureContent) {
      attributes[SEMCONV.attributes.input] = event.input;
    }
    state.rootSpan.setAttributes(attributes);
  }

  private handleLayerPattern(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'layer.pattern' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const attributes: Attributes = {
      [SEMCONV.attributes.matched]: event.matched,
      [SEMCONV.attributes.accepted]: event.accepted,
    };
    if (event.patternId !== undefined) {
      attributes[SEMCONV.attributes.patternId] = event.patternId;
    }
    if (event.confidence !== undefined) {
      attributes[SEMCONV.attributes.layerConfidence] = event.confidence;
    }
    this.recordChildSpan(state, SEMCONV.spans.pattern, attributes);
  }

  private handleLayerDecomposition(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'layer.decomposition' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const attributes: Attributes = {
      [SEMCONV.attributes.decompositionCompound]: event.compound,
      [SEMCONV.attributes.accepted]: event.accepted,
    };
    if (event.clauseCount !== undefined) {
      attributes[SEMCONV.attributes.decompositionClauses] = event.clauseCount;
    }
    if (event.confidence !== undefined) {
      attributes[SEMCONV.attributes.layerConfidence] = event.confidence;
    }
    this.recordChildSpan(state, SEMCONV.spans.decomposition, attributes);
  }

  private handleLayerTemplate(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'layer.template' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const attributes: Attributes = {
      [SEMCONV.attributes.matched]: event.matched,
      [SEMCONV.attributes.accepted]: event.accepted,
    };
    if (event.templateName !== undefined) {
      attributes[SEMCONV.attributes.templateName] = event.templateName;
    }
    if (event.confidence !== undefined) {
      attributes[SEMCONV.attributes.layerConfidence] = event.confidence;
    }
    if (event.unfilledSlots !== undefined) {
      attributes[SEMCONV.attributes.templateUnfilledSlots] = event.unfilledSlots;
    }
    this.recordChildSpan(state, SEMCONV.spans.template, attributes);
  }

  private handleLayerLlm(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'layer.llm' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    state.rootSpan.setAttributes({
      [SEMCONV.attributes.llmProviderCount]: event.providerCount,
      [SEMCONV.attributes.llmProviders]: [...event.providersTried],
    });
  }

  private handleValidationCompleted(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'validation.completed' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const firstError = event.result.errors[0];
    const stage = firstError !== undefined ? firstError.stage : SEMCONV.values.validationAllStages;
    const codes = event.result.errors.map((error) => error.code);
    const attributes: Attributes = {
      [SEMCONV.attributes.validationStage]: stage,
      [SEMCONV.attributes.validationOrigin]: event.origin,
      [SEMCONV.attributes.validationAttempt]: event.attempt,
      [SEMCONV.attributes.validationValid]: event.result.valid,
      [SEMCONV.attributes.validationErrorCount]: event.result.errors.length,
    };
    if (codes.length > 0) {
      attributes[SEMCONV.attributes.validationErrorCodes] = codes;
    }
    const span = this.tracer.startSpan(
      SEMCONV.spans.validation,
      {
        kind: SpanKind.INTERNAL,
        attributes: { ...state.logAttributes, ...attributes },
        startTime: toHrTime(event.timestamp - event.durationMs),
      },
      state.rootContext,
    );
    span.end(toHrTime(event.timestamp));

    this.metrics.recordValidation({
      stage,
      origin: event.origin,
      errors: event.result.errors,
      durationMs: event.durationMs,
      dimensions: generationContext.telemetry.dimensions,
    });

    if (!event.result.valid && this.options.logValidationFailures) {
      const logAttributes: LogAttributes = {
        ...state.logAttributes,
        [SEMCONV.attributes.requestId]: event.requestId,
        [SEMCONV.attributes.validationStage]: stage,
        [SEMCONV.attributes.validationCode]: codes.length > 0 ? codes.join(',') : 'unknown',
        [SEMCONV.attributes.validationOrigin]: event.origin,
        [SEMCONV.attributes.validationAttempt]: event.attempt,
      };
      if (this.options.captureContent) {
        logAttributes[SEMCONV.attributes.expression] = event.expression;
      }
      this.logs.validationFailure(logAttributes, state.rootContext);
    }
  }

  private handlePromptEnriched(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'prompt.enriched' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const attributes: Attributes = {
      [SEMCONV.attributes.promptPhase]: event.phase,
      [SEMCONV.attributes.promptAttempt]: event.attempt,
      [SEMCONV.attributes.promptEnrichers]: event.applied.map((enricher) => enricher.name),
      [SEMCONV.attributes.promptAppendedChars]: event.applied.reduce(
        (total, enricher) => total + enricher.appendedChars,
        0,
      ),
      [SEMCONV.attributes.promptSkipped]: event.skipped.map(
        (skipped) => `${skipped.name}:${skipped.reason}`,
      ),
    };
    if (event.attributes !== undefined) {
      const patchAttributes = hostAttributes(event.attributes);
      Object.assign(attributes, patchAttributes);
      state.rootSpan.setAttributes(patchAttributes);
      Object.assign(state.logAttributes, patchAttributes);
    }
    this.recordChildSpan(state, SEMCONV.spans.promptEnrich, attributes);
  }

  private handleSelfCorrectionCompleted(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'self-correction.completed' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    this.recordChildSpan(state, SEMCONV.spans.selfCorrection, {
      [SEMCONV.attributes.selfCorrectionAttempts]: event.attempts,
      [SEMCONV.attributes.selfCorrectionCorrected]: event.corrected,
    });
    this.metrics.recordSelfCorrection(event.attempts, generationContext.telemetry.dimensions);
  }

  private handleLlmCall(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'llm.call' }>,
    generationContext: GenerationContext,
  ): void {
    if (event.success) return;
    const state = this.stateFor(requestId, generationContext);
    const attributes: LogAttributes = {
      ...state.logAttributes,
      [SEMCONV.attributes.requestId]: event.requestId,
      [SEMCONV.genAi.providerName]: event.providerName,
      [SEMCONV.errors.errorType]: event.errorType ?? 'Error',
      [SEMCONV.attributes.llmAttempt]: event.attempt,
    };
    if (event.model !== undefined) {
      attributes[SEMCONV.genAi.requestModel] = event.model;
    }
    if (this.options.captureContent) {
      attributes[SEMCONV.genAi.inputMessages] = serializeMessage('user', event.prompt.user);
    }
    this.logs.llmError(attributes, state.rootContext);
  }

  private handleGenerationCompleted(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'generation.completed' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const attributes: Attributes = {
      [SEMCONV.attributes.strategy]: event.strategy,
      [SEMCONV.attributes.confidence]: event.confidence,
      [SEMCONV.attributes.success]: true,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeCompleted,
    };
    if (this.options.captureContent) {
      attributes[SEMCONV.attributes.expression] = event.expression;
    }
    state.rootSpan.setAttributes(attributes);
    state.rootSpan.setStatus({ code: SpanStatusCode.OK });
    state.rootSpan.end();
    this.states.delete(requestId);
    this.metrics.recordGeneration(
      event.strategy,
      SEMCONV.values.outcomeCompleted,
      event.latencyMs,
      generationContext.telemetry.dimensions,
    );
  }

  private handleGenerationFailed(
    requestId: string,
    event: Extract<GenerationEvent, { type: 'generation.failed' }>,
    generationContext: GenerationContext,
  ): void {
    const state = this.stateFor(requestId, generationContext);
    const refusalCode = event.error.code ?? event.error.name;
    const attributes: Attributes = {
      [SEMCONV.attributes.success]: false,
      [SEMCONV.attributes.outcome]: SEMCONV.values.outcomeFailed,
      [SEMCONV.attributes.failureStage]: event.stage,
      [SEMCONV.attributes.refusalCode]: refusalCode,
      [SEMCONV.errors.errorType]: refusalCode,
    };
    if (this.options.captureContent) {
      attributes[SEMCONV.attributes.input] = state.input;
      state.rootSpan.setStatus({ code: SpanStatusCode.ERROR, message: event.error.message });
    } else {
      state.rootSpan.setStatus({ code: SpanStatusCode.ERROR });
    }
    state.rootSpan.setAttributes(attributes);

    const logAttributes: LogAttributes = {
      ...state.logAttributes,
      [SEMCONV.attributes.requestId]: event.requestId,
      [SEMCONV.attributes.refusalCode]: refusalCode,
      [SEMCONV.attributes.failureStage]: event.stage,
      [SEMCONV.errors.errorType]: refusalCode,
    };
    if (this.options.captureContent) {
      logAttributes[SEMCONV.attributes.input] = state.input;
    }
    this.logs.refused(logAttributes, state.rootContext);

    state.rootSpan.end();
    this.states.delete(requestId);
    this.metrics.recordGeneration(
      SEMCONV.values.strategyNone,
      SEMCONV.values.outcomeFailed,
      Date.now() - state.startedAt,
      generationContext.telemetry.dimensions,
    );
    this.metrics.recordRefusal(refusalCode, generationContext.telemetry.dimensions);
  }

  // ============================================================
  // LLM call middleware
  // ============================================================

  public async wrap(
    call: (
      prompt: Readonly<LLMPrompt>,
      options: Readonly<LLMGenerateOptions>,
    ) => Promise<LLMResponse>,
    llmContext: LLMCallContext,
  ): Promise<LLMResponse> {
    const state = this.states.get(llmContext.requestId);
    const dimensions = state?.telemetry.dimensions ?? {};
    const parentContext = state?.rootContext ?? otelContext.active();
    const requestModel = llmContext.model;
    const spanName =
      requestModel !== undefined
        ? `${SEMCONV.spans.chatPrefix}${requestModel}`
        : SEMCONV.values.operationChat;
    const attributes: Attributes = {
      [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
      [SEMCONV.genAi.providerName]: llmContext.providerName,
    };
    if (requestModel !== undefined) {
      attributes[SEMCONV.genAi.requestModel] = requestModel;
    }
    if (this.options.captureContent) {
      attributes[SEMCONV.genAi.systemInstructions] = llmContext.prompt.system;
      attributes[SEMCONV.genAi.inputMessages] = serializeMessage('user', llmContext.prompt.user);
    }
    const span = this.tracer.startSpan(
      spanName,
      { kind: SpanKind.CLIENT, attributes: { ...(state?.logAttributes ?? {}), ...attributes } },
      parentContext,
    );
    const spanContext = trace.setSpan(parentContext, span);
    const startedAt = Date.now();

    try {
      const response = await otelContext.with(spanContext, () =>
        call(llmContext.prompt, llmContext.generateOptions),
      );
      const durationMs = Date.now() - startedAt;
      const usage = response.usage;
      const responseAttributes: Attributes = {
        [SEMCONV.genAi.responseModel]: response.model,
        [SEMCONV.genAi.finishReasons]: [response.finishReason],
      };
      if (usage !== undefined) {
        responseAttributes[SEMCONV.genAi.inputTokens] = usage.promptTokens;
        responseAttributes[SEMCONV.genAi.outputTokens] = usage.completionTokens;
      }
      if (this.options.captureContent) {
        responseAttributes[SEMCONV.genAi.outputMessages] = serializeMessage(
          'assistant',
          response.text,
        );
      }
      span.setAttributes(responseAttributes);
      span.setStatus({ code: SpanStatusCode.OK });
      span.end();
      this.metrics.recordLlmCall({
        success: true,
        providerName: llmContext.providerName,
        model: requestModel ?? response.model,
        durationMs,
        usage,
        dimensions,
      });
      return response;
    } catch (error) {
      const durationMs = Date.now() - startedAt;
      const errorType = errorName(error);
      span.setAttributes({ [SEMCONV.errors.errorType]: errorType });
      span.addEvent(SEMCONV.events.clientOperationException, {
        [SEMCONV.errors.exceptionType]: errorType,
        [SEMCONV.errors.exceptionMessage]: cap(errorMessage(error), MAX_EXCEPTION_ATTRIBUTE_LENGTH),
        [SEMCONV.errors.exceptionStacktrace]: cap(
          errorStack(error),
          MAX_EXCEPTION_ATTRIBUTE_LENGTH,
        ),
      });
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      this.metrics.recordLlmCall({
        success: false,
        providerName: llmContext.providerName,
        model: requestModel,
        errorType,
        durationMs,
        dimensions,
      });
      throw error;
    }
  }

  // ============================================================
  // Diagnostics
  // ============================================================

  public handleDiagnostic(diagnostic: ExtensionDiagnostic): void {
    const state =
      diagnostic.requestId !== undefined ? this.states.get(diagnostic.requestId) : undefined;
    this.metrics.recordHookError(
      diagnostic.kind,
      diagnostic.name,
      state !== undefined ? state.telemetry.dimensions : {},
    );
    const attributes: LogAttributes = {
      ...(state !== undefined ? state.logAttributes : {}),
      [SEMCONV.attributes.hookKind]: diagnostic.kind,
      [SEMCONV.attributes.hookName]: diagnostic.name,
    };
    if (diagnostic.requestId !== undefined) {
      attributes[SEMCONV.attributes.requestId] = diagnostic.requestId;
    }
    this.logs.hookError(attributes, state?.rootContext);
  }

  // ============================================================
  // Helpers
  // ============================================================

  private createState(requestId: string, generationContext: GenerationContext): GenerationState {
    const host = hostAttributes(generationContext.telemetry.attributes);
    const rootSpan = this.tracer.startSpan(SEMCONV.spans.generate, {
      kind: SpanKind.INTERNAL,
      attributes: {
        ...host,
        [SEMCONV.attributes.requestId]: requestId,
      },
    });
    const rootContext = trace.setSpan(otelContext.active(), rootSpan);
    const state: GenerationState = {
      rootSpan,
      rootContext,
      telemetry: generationContext.telemetry,
      startedAt: Date.now(),
      logAttributes: host,
      input: '',
    };
    this.states.set(requestId, state);
    return state;
  }

  private stateFor(requestId: string, generationContext: GenerationContext): GenerationState {
    return this.states.get(requestId) ?? this.createState(requestId, generationContext);
  }

  private recordChildSpan(state: GenerationState, name: string, attributes: Attributes): void {
    const span = this.tracer.startSpan(
      name,
      { kind: SpanKind.INTERNAL, attributes: { ...state.logAttributes, ...attributes } },
      state.rootContext,
    );
    span.end();
  }
}

// ============================================================
// Factory
// ============================================================

/**
 * Create the core extension configuration that maps generations to
 * OpenTelemetry traces, metrics and logs. Returns valid extensions even when
 * no OTel provider is registered (the OTel API is then a no-op).
 */
export function createOtelExtensions(options: OtelExtensionOptions = {}): ExtensionConfig {
  const resolved = resolveOtelOptions(options);
  const scope = {
    name: resolved.instrumentationName,
    version: resolved.instrumentationVersion,
  };
  const metrics = new OtelMetrics(resolved.meterProvider, scope, resolved.dimensionAllowlist);
  const logs = new OtelLogs(resolved.loggerProvider, scope);
  const tracer = resolved.tracerProvider.getTracer(scope.name, scope.version);
  const adapter = new OtelAdapter(resolved, metrics, logs, tracer);
  return {
    hooks: [adapter],
    llmMiddleware: [adapter],
    onDiagnostic: (diagnostic) => adapter.handleDiagnostic(diagnostic),
  };
}

// ============================================================
// Module helpers
// ============================================================

function errorName(error: unknown): string {
  if (error instanceof Error) {
    return error.name || 'Error';
  }
  return 'Error';
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function errorStack(error: unknown): string {
  if (error instanceof Error && error.stack) return error.stack;
  return '';
}

function cap(value: string, maxLength: number): string {
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function serializeMessage(role: 'user' | 'assistant', content: string): string {
  return JSON.stringify([{ role, content }]);
}
