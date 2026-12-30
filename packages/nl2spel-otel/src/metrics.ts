import type { Attributes, Counter, Histogram, MeterProvider } from '@opentelemetry/api';
import type { LLMUsage, ValidationError } from '@agentix-e/nl2spel';
import { dimensionAttributes } from './attributes.js';
import type { TelemetryBag } from './attributes.js';
import { GEN_AI_DURATION_BUCKETS, GEN_AI_TOKEN_BUCKETS, SEMCONV } from './semconv.js';

/** Instrumentation scope shared by every signal. */
export interface InstrumentationScopeInfo {
  readonly name: string;
  readonly version: string;
}

export interface ValidationMetricInput {
  readonly stage: string;
  readonly origin: string;
  readonly errors: readonly Pick<ValidationError, 'code' | 'stage'>[];
  readonly durationMs: number;
  readonly dimensions: TelemetryBag;
}

export type LlmCallMetricInput =
  | {
      readonly success: true;
      readonly providerName: string;
      readonly model?: string;
      readonly durationMs: number;
      readonly usage?: LLMUsage;
      readonly dimensions: TelemetryBag;
    }
  | {
      readonly success: false;
      readonly providerName: string;
      readonly model?: string;
      readonly durationMs: number;
      readonly errorType: string;
      readonly dimensions: TelemetryBag;
    };

/**
 * All library and GenAI metric instruments. Host dimensions are applied to
 * every instrument, filtered by the optional allowlist; library attributes are
 * merged last so host keys can never overwrite them.
 */
export class OtelMetrics {
  private readonly generations: Counter;
  private readonly generationDuration: Histogram;
  private readonly genAiOperationDuration: Histogram;
  private readonly genAiTokenUsage: Histogram;
  private readonly validationFailures: Counter;
  private readonly validationDuration: Histogram;
  private readonly selfCorrectionAttempts: Histogram;
  private readonly refusals: Counter;
  private readonly hookErrors: Counter;
  private readonly dimensionAllowlist: ReadonlySet<string> | undefined;

  constructor(
    provider: MeterProvider,
    scope: InstrumentationScopeInfo,
    dimensionAllowlist?: ReadonlySet<string>,
  ) {
    const meter = provider.getMeter(scope.name, scope.version);
    this.dimensionAllowlist = dimensionAllowlist;
    this.genAiOperationDuration = meter.createHistogram(SEMCONV.metrics.genAiOperationDuration, {
      description: 'GenAI operation duration',
      unit: 's',
      advice: { explicitBucketBoundaries: [...GEN_AI_DURATION_BUCKETS] },
    });
    this.genAiTokenUsage = meter.createHistogram(SEMCONV.metrics.genAiTokenUsage, {
      description: 'GenAI token usage',
      unit: '{token}',
      advice: { explicitBucketBoundaries: [...GEN_AI_TOKEN_BUCKETS] },
    });
    this.generations = meter.createCounter(SEMCONV.metrics.generations, {
      description: 'Generation requests by strategy and outcome',
      unit: '{generation}',
    });
    this.generationDuration = meter.createHistogram(SEMCONV.metrics.generationDuration, {
      description: 'End-to-end generation latency',
      unit: 's',
    });
    this.validationFailures = meter.createCounter(SEMCONV.metrics.validationFailures, {
      description: 'Validation failures by stage, code and origin',
      unit: '{failure}',
    });
    this.validationDuration = meter.createHistogram(SEMCONV.metrics.validationDuration, {
      description: 'Validation run duration',
      unit: 's',
    });
    this.selfCorrectionAttempts = meter.createHistogram(SEMCONV.metrics.selfCorrectionAttempts, {
      description: 'Self-correction attempts per generation',
      unit: '{attempt}',
    });
    this.refusals = meter.createCounter(SEMCONV.metrics.refusals, {
      description: 'Generation refusals by refusal code',
      unit: '{refusal}',
    });
    this.hookErrors = meter.createCounter(SEMCONV.metrics.hookErrors, {
      description: 'Extension diagnostics by kind and name',
      unit: '{error}',
    });
  }

  public recordGeneration(
    strategy: string,
    outcome: string,
    durationMs: number,
    dimensions: TelemetryBag,
  ): void {
    const attributes = this.withDimensions(dimensions, {
      [SEMCONV.attributes.strategy]: strategy,
      [SEMCONV.attributes.outcome]: outcome,
    });
    this.generations.add(1, attributes);
    this.generationDuration.record(durationMs / 1000, attributes);
  }

  public recordValidation(input: ValidationMetricInput): void {
    const base = dimensionAttributes(input.dimensions, this.dimensionAllowlist);
    this.validationDuration.record(input.durationMs / 1000, {
      ...base,
      [SEMCONV.attributes.validationStage]: input.stage,
    });
    for (const error of input.errors) {
      this.validationFailures.add(1, {
        ...base,
        [SEMCONV.attributes.validationStage]: error.stage,
        [SEMCONV.attributes.validationCode]: error.code,
        [SEMCONV.attributes.validationOrigin]: input.origin,
      });
    }
  }

  public recordSelfCorrection(attempts: number, dimensions: TelemetryBag): void {
    const attributes = this.withDimensions(dimensions, {
      [SEMCONV.attributes.strategy]: SEMCONV.values.strategyLlmApi,
    });
    this.selfCorrectionAttempts.record(attempts, attributes);
  }

  public recordRefusal(code: string, dimensions: TelemetryBag): void {
    const attributes = this.withDimensions(dimensions, {
      [SEMCONV.attributes.refusalCode]: code,
    });
    this.refusals.add(1, attributes);
  }

  public recordHookError(kind: string, name: string, dimensions: TelemetryBag): void {
    const attributes = this.withDimensions(dimensions, {
      [SEMCONV.attributes.hookKind]: kind,
      [SEMCONV.attributes.hookName]: name,
    });
    this.hookErrors.add(1, attributes);
  }

  public recordLlmCall(input: LlmCallMetricInput): void {
    const base: Attributes = {
      ...dimensionAttributes(input.dimensions, this.dimensionAllowlist),
      [SEMCONV.genAi.operationName]: SEMCONV.values.operationChat,
      [SEMCONV.genAi.providerName]: input.providerName,
    };
    if (input.model !== undefined) {
      base[SEMCONV.genAi.requestModel] = input.model;
    }

    const durationAttributes: Attributes = { ...base };
    if (!input.success) {
      durationAttributes[SEMCONV.errors.errorType] = input.errorType;
    }
    this.genAiOperationDuration.record(input.durationMs / 1000, durationAttributes);

    if (input.success && input.usage !== undefined) {
      this.genAiTokenUsage.record(input.usage.promptTokens, {
        ...base,
        [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeInput,
      });
      this.genAiTokenUsage.record(input.usage.completionTokens, {
        ...base,
        [SEMCONV.genAi.tokenType]: SEMCONV.values.tokenTypeOutput,
      });
    }
  }

  private withDimensions(dimensions: TelemetryBag, library: Attributes): Attributes {
    return {
      ...dimensionAttributes(dimensions, this.dimensionAllowlist),
      ...library,
    };
  }
}
