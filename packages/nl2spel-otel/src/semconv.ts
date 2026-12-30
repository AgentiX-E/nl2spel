/**
 * Pinned semantic-convention mapping.
 *
 * Every OpenTelemetry attribute, metric, log event and bucket name emitted by
 * this package lives in this module. The GenAI conventions are Development and
 * move separately from the core specification, so upgrading them is a reviewed
 * change to this one file plus its snapshot test.
 */
export const SEMCONV_REVISION = 'genai-2026-12-30' as const;
export type SemconvRevision = typeof SEMCONV_REVISION;

/** Recommended `gen_ai.client.operation.duration` bucket boundaries (seconds). */
export const GEN_AI_DURATION_BUCKETS: readonly number[] = Object.freeze([
  0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92,
]);

/** Recommended `gen_ai.client.token.usage` bucket boundaries (tokens). */
export const GEN_AI_TOKEN_BUCKETS: readonly number[] = Object.freeze([
  1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864,
]);

/**
 * Names grouped by signal. Library-owned attributes use the `nl2spel.` prefix;
 * GenAI attributes and metrics use the pinned convention names.
 */
export const SEMCONV = Object.freeze({
  spans: Object.freeze({
    generate: 'nl2spel.generate',
    pattern: 'nl2spel.pattern',
    decomposition: 'nl2spel.decomposition',
    template: 'nl2spel.template',
    validation: 'nl2spel.validation',
    selfCorrection: 'nl2spel.self_correction',
    promptEnrich: 'nl2spel.prompt.enrich',
    /** Client span name: `chat <model>`. */
    chatPrefix: 'chat ',
  }),
  events: Object.freeze({
    clientOperationException: 'gen_ai.client.operation.exception',
  }),
  attributes: Object.freeze({
    requestId: 'nl2spel.request_id',
    strategy: 'nl2spel.strategy',
    confidence: 'nl2spel.confidence',
    success: 'nl2spel.success',
    validationEnabled: 'nl2spel.validation.enabled',
    selfCorrectionEnabled: 'nl2spel.self_correction.enabled',
    offlineOnly: 'nl2spel.offline_only',
    patternId: 'nl2spel.pattern.id',
    matched: 'nl2spel.layer.matched',
    accepted: 'nl2spel.layer.accepted',
    layerConfidence: 'nl2spel.layer.confidence',
    templateName: 'nl2spel.template.name',
    templateUnfilledSlots: 'nl2spel.template.unfilled_slots',
    decompositionCompound: 'nl2spel.decomposition.compound',
    decompositionClauses: 'nl2spel.decomposition.clauses',
    llmProviderCount: 'nl2spel.llm.provider_count',
    llmProviders: 'nl2spel.llm.providers',
    llmAttempt: 'nl2spel.llm.attempt',
    validationOrigin: 'nl2spel.validation.origin',
    validationAttempt: 'nl2spel.validation.attempt',
    validationValid: 'nl2spel.validation.valid',
    validationErrorCount: 'nl2spel.validation.error.count',
    validationErrorCodes: 'nl2spel.validation.error.codes',
    validationStage: 'nl2spel.validation.stage',
    validationCode: 'nl2spel.validation.code',
    promptPhase: 'nl2spel.prompt.phase',
    promptAttempt: 'nl2spel.prompt.attempt',
    promptEnrichers: 'nl2spel.prompt.enrichers',
    promptAppendedChars: 'nl2spel.prompt.appended_chars',
    promptSkipped: 'nl2spel.prompt.skipped',
    selfCorrectionAttempts: 'nl2spel.self_correction.attempts',
    selfCorrectionCorrected: 'nl2spel.self_correction.corrected',
    failureStage: 'nl2spel.failure.stage',
    refusalCode: 'nl2spel.refusal.code',
    hookKind: 'nl2spel.hook.kind',
    hookName: 'nl2spel.hook.name',
    outcome: 'nl2spel.outcome',
    input: 'nl2spel.input',
    prompt: 'nl2spel.prompt',
    expression: 'nl2spel.expression',
  }),
  genAi: Object.freeze({
    operationName: 'gen_ai.operation.name',
    providerName: 'gen_ai.provider.name',
    requestModel: 'gen_ai.request.model',
    responseModel: 'gen_ai.response.model',
    inputTokens: 'gen_ai.usage.input_tokens',
    outputTokens: 'gen_ai.usage.output_tokens',
    finishReasons: 'gen_ai.response.finish_reasons',
    tokenType: 'gen_ai.token.type',
    systemInstructions: 'gen_ai.system_instructions',
    inputMessages: 'gen_ai.input.messages',
    outputMessages: 'gen_ai.output.messages',
  }),
  errors: Object.freeze({
    errorType: 'error.type',
    exceptionType: 'exception.type',
    exceptionMessage: 'exception.message',
    exceptionStacktrace: 'exception.stacktrace',
  }),
  metrics: Object.freeze({
    genAiOperationDuration: 'gen_ai.client.operation.duration',
    genAiTokenUsage: 'gen_ai.client.token.usage',
    generations: 'nl2spel.generations',
    generationDuration: 'nl2spel.generation.duration',
    validationFailures: 'nl2spel.validation.failures',
    validationDuration: 'nl2spel.validation.duration',
    selfCorrectionAttempts: 'nl2spel.self_correction.attempts',
    refusals: 'nl2spel.refusals',
    hookErrors: 'nl2spel.hook.errors',
  }),
  logs: Object.freeze({
    refused: 'nl2spel.response.refused',
    llmError: 'nl2spel.llm.error',
    validationFailure: 'nl2spel.validation.failure',
    hookError: 'nl2spel.hook.error',
  }),
  values: Object.freeze({
    operationChat: 'chat',
    tokenTypeInput: 'input',
    tokenTypeOutput: 'output',
    outcomeCompleted: 'completed',
    outcomeFailed: 'failed',
    strategyNone: 'none',
    strategyLlmApi: 'llm-api',
    /** Pseudo-stage for a validation run that produced no failing stage. */
    validationAllStages: 'all',
  }),
});

export type Semconv = typeof SEMCONV;
