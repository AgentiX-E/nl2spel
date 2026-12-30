import type { ContextSchema } from '@agentix-e/spel-ts';
import type {
  LLMGenerateOptions,
  LLMPrompt,
  LLMResponse,
  LLMUsage,
} from '../provider/llm-provider.js';
import type { ValidationError, ValidationResult } from '../validation/validation-pipeline.js';
import type { CorrectionLog } from '../validation/self-correction-loop.js';

// ============================================================
// Telemetry context
// ============================================================

/** Scalar value allowed in telemetry attributes, dimensions and prompt patches. */
export type TelemetryValue = string | number | boolean;

/**
 * Host-supplied telemetry attached to a single generation call.
 *
 * `attributes` travel to spans and logs and may be high-cardinality (request ids,
 * tenant ids). `dimensions` travel to metrics only and must be low-cardinality
 * (feature flag, environment, model family). Keys in the `nl2spel.*`, `gen_ai.*`
 * and `exception.*` namespaces and the key `error.type` are reserved and dropped.
 */
export interface TelemetryContext {
  /** Correlation id; generated when telemetry or extensions are configured. */
  readonly requestId?: string;
  /** Span/log attributes. High cardinality allowed. */
  readonly attributes?: Readonly<Record<string, TelemetryValue>>;
  /** Metric dimensions. Low cardinality required. */
  readonly dimensions?: Readonly<Record<string, TelemetryValue>>;
}

/** Engine-level telemetry defaults applied to every generation call. */
export interface TelemetryConfig {
  /** Default span/log attributes (overridden by per-call attributes). */
  readonly attributes?: Readonly<Record<string, TelemetryValue>>;
  /** Default metric dimensions (overridden by per-call dimensions). */
  readonly dimensions?: Readonly<Record<string, TelemetryValue>>;
}

/** Validated telemetry for one generation call. */
export interface ResolvedTelemetry {
  readonly requestId: string;
  readonly attributes: Readonly<Record<string, TelemetryValue>>;
  readonly dimensions: Readonly<Record<string, TelemetryValue>>;
}

// ============================================================
// Diagnostics
// ============================================================

export type ExtensionDiagnosticKind = 'hook' | 'enricher' | 'middleware' | 'telemetry' | 'internal';

/** A non-fatal problem in a host extension or in host telemetry input. */
export interface ExtensionDiagnostic {
  readonly kind: ExtensionDiagnosticKind;
  /** Extension name, or the affected telemetry scope/key for telemetry issues. */
  readonly name: string;
  readonly message: string;
  readonly requestId?: string;
}

export type ExtensionDiagnosticHandler = (diagnostic: ExtensionDiagnostic) => void;

// ============================================================
// Lifecycle hooks
// ============================================================

/** Fields shared by every lifecycle event. */
export interface GenerationEventBase {
  readonly schemaVersion: 1;
  readonly requestId: string;
  /** Milliseconds since the Unix epoch (Date.now()). */
  readonly timestamp: number;
}

export interface GenerationStartEvent extends GenerationEventBase {
  readonly type: 'generation.start';
  /** Raw user input (sensitive; trusted in-process consumers only). */
  readonly input: string;
  readonly options: {
    readonly offlineOnly: boolean;
    readonly enableValidation: boolean;
    readonly enableSelfCorrection?: boolean;
    readonly language?: 'zh' | 'en';
    readonly contextSchemaProvided: boolean;
  };
}

export interface LayerPatternEvent extends GenerationEventBase {
  readonly type: 'layer.pattern';
  readonly matched: boolean;
  readonly accepted: boolean;
  readonly patternId?: string;
  readonly confidence?: number;
}

export interface LayerDecompositionEvent extends GenerationEventBase {
  readonly type: 'layer.decomposition';
  readonly compound: boolean;
  readonly clauseCount?: number;
  readonly accepted: boolean;
  readonly confidence?: number;
}

export interface LayerTemplateEvent extends GenerationEventBase {
  readonly type: 'layer.template';
  readonly matched: boolean;
  readonly accepted: boolean;
  readonly templateName?: string;
  readonly confidence?: number;
  readonly unfilledSlots?: number;
}

export interface LayerLlmEvent extends GenerationEventBase {
  readonly type: 'layer.llm';
  readonly providerCount: number;
  readonly providersTried: readonly string[];
}

export type ValidationOrigin = 'candidate' | 'initial' | 'correction';

export interface ValidationCompletedEvent extends GenerationEventBase {
  readonly type: 'validation.completed';
  /** Correction attempt index: 0 for candidate/initial, 1..N for corrections. */
  readonly attempt: number;
  readonly origin: ValidationOrigin;
  readonly expression: string;
  readonly result: ValidationResult;
  /** Wall-clock duration of the validation run in milliseconds. */
  readonly durationMs: number;
}

export interface PromptEnrichedEvent extends GenerationEventBase {
  readonly type: 'prompt.enriched';
  readonly phase: 'initial' | 'correction';
  readonly attempt: number;
  readonly applied: readonly { readonly name: string; readonly appendedChars: number }[];
  readonly skipped: readonly {
    readonly name: string;
    readonly reason: 'empty' | 'invalid' | 'error';
  }[];
  readonly attributes?: Readonly<Record<string, TelemetryValue>>;
}

export interface LlmCallEvent extends GenerationEventBase {
  readonly type: 'llm.call';
  readonly operationId: string;
  readonly providerName: string;
  readonly model?: string;
  /** 0 for the initial call, 1..N for self-correction calls. */
  readonly attempt: number;
  readonly durationMs: number;
  readonly success: boolean;
  readonly finishReason?: LLMResponse['finishReason'];
  readonly usage?: LLMUsage;
  readonly errorType?: string;
  /** Prompt sent to the provider (sensitive; trusted consumers only). */
  readonly prompt: LLMPrompt;
  /** Response text when the call succeeded (sensitive). */
  readonly responseText?: string;
}

export interface SelfCorrectionCompletedEvent extends GenerationEventBase {
  readonly type: 'self-correction.completed';
  readonly corrected: boolean;
  readonly attempts: number;
  readonly logs: readonly CorrectionLog[];
}

export interface GenerationCompletedEvent extends GenerationEventBase {
  readonly type: 'generation.completed';
  readonly expression: string;
  readonly strategy: string;
  readonly confidence: number;
  readonly latencyMs: number;
}

export type GenerationFailedStage = 'route' | 'offline' | 'finalize';

export interface GenerationFailedEvent extends GenerationEventBase {
  readonly type: 'generation.failed';
  readonly stage: GenerationFailedStage;
  readonly error: {
    readonly name: string;
    readonly code?: string;
    readonly message: string;
  };
}

export type GenerationEvent =
  | GenerationStartEvent
  | LayerPatternEvent
  | LayerDecompositionEvent
  | LayerTemplateEvent
  | LayerLlmEvent
  | ValidationCompletedEvent
  | PromptEnrichedEvent
  | LlmCallEvent
  | SelfCorrectionCompletedEvent
  | GenerationCompletedEvent
  | GenerationFailedEvent;

/** Read-only view of the generation attached to every hook invocation. */
export interface GenerationContext {
  readonly requestId: string;
  readonly input: string;
  readonly telemetry: ResolvedTelemetry;
}

/**
 * Read-only lifecycle observer. Hooks are invoked in registration order, each
 * awaited; a throwing hook is reported through `onDiagnostic` and skipped.
 */
export interface GenerationHooks {
  readonly name: string;
  onEvent(event: GenerationEvent, context: GenerationContext): void | Promise<void>;
}

// ============================================================
// Prompt enrichment
// ============================================================

export interface PromptEnrichmentContext {
  readonly requestId: string;
  readonly phase: 'initial' | 'correction';
  /** 0 for the initial prompt, 1..maxCorrectionAttempts for corrections. */
  readonly attempt: number;
  readonly input: string;
  readonly contextSchema?: ContextSchema;
  readonly prompt: Readonly<LLMPrompt>;
  /** Previous expression, present when phase === 'correction'. */
  readonly previousOutput?: string;
  /** Validation errors that triggered the correction, when available. */
  readonly validationErrors?: readonly ValidationError[];
}

/** Append-only addition to the user prompt plus trace/log attributes. */
export interface PromptPatch {
  /** Text appended after the original user prompt in a separate block. */
  readonly append: string;
  /** Span/log attributes only; never written to metrics. */
  readonly attributes?: Readonly<Record<string, TelemetryValue>>;
}

/**
 * The only supported prompt extension point. Runs before each LLM call; the
 * returned patch is appended to the prompt, never replacing existing content.
 */
export interface PromptEnricher {
  readonly name: string;
  enrich(
    context: PromptEnrichmentContext,
  ): PromptPatch | undefined | null | Promise<PromptPatch | undefined | null>;
}

// ============================================================
// LLM call middleware
// ============================================================

export interface LLMCallContext {
  readonly requestId: string;
  readonly operationId: string;
  readonly attempt: number;
  readonly providerName: string;
  readonly model?: string;
  readonly prompt: Readonly<LLMPrompt>;
  readonly generateOptions: Readonly<LLMGenerateOptions>;
}

/**
 * Onion middleware around exactly one provider call. Intended for context
 * propagation and provider-call observation (for example an OTel client span).
 * It must not alter the prompt, options or returned response; the provider call
 * itself is always executed with the original prompt and options.
 */
export interface LLMCallMiddleware {
  readonly name: string;
  wrap(
    call: (
      prompt: Readonly<LLMPrompt>,
      options: Readonly<LLMGenerateOptions>,
    ) => Promise<LLMResponse>,
    context: LLMCallContext,
  ): Promise<LLMResponse>;
}

// ============================================================
// Extension configuration
// ============================================================

export interface GenerationExtensions {
  readonly hooks?: readonly GenerationHooks[];
  readonly promptEnrichers?: readonly PromptEnricher[];
  readonly llmMiddleware?: readonly LLMCallMiddleware[];
}

export interface ExtensionConfig extends GenerationExtensions {
  /** Receives non-fatal extension and telemetry problems; never throws. */
  readonly onDiagnostic?: ExtensionDiagnosticHandler;
}
