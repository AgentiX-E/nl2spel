import { PatternMatcher } from '../pattern/pattern-matcher.js';
import { BUILTIN_PATTERNS } from '../pattern/builtin-patterns.js';
import {
  decompose,
  splitClauses,
  patternExpressesWholeSentence,
  patternJoinsClauses,
  regroupClauses,
  UnconvertibleClauseError,
} from '../pattern/clause-splitter.js';
import { IntentClassifier } from '../template/intent-classifier.js';
import { TemplateEngine } from '../template/template-engine.js';
import type { TemplateResult } from '../template/template-engine.js';
import { PromptBuilder } from '../template/prompts/prompt-builder.js';
import { ProviderRegistry } from '../provider/provider-registry.js';
import type { ContextSchema, SpelEvaluator } from '@agentix-e/spel-ts';
import type {
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
} from '../provider/llm-provider.js';
import { ValidationPipeline } from '../validation/validation-pipeline.js';
import { AutoFixer } from '../validation/auto-fixer.js';
import { SelfCorrectionLoop } from '../validation/self-correction-loop.js';
import type { SelfCorrectionHooks } from '../validation/self-correction-loop.js';
import { ExtensionRunner, type ExtensionSession } from '../extensions/runner.js';
import { eventBase } from '../extensions/events.js';
import { NL2SPEL_ERROR_CODES, codedError } from '../utils/error-codes.js';
import type { ExtensionConfig, TelemetryConfig, TelemetryContext } from '../extensions/types.js';

export type StrategyType = 'pattern' | 'template' | 'llm-api' | 'llm-fallback' | 'none';

export interface StrategyResult {
  /** Generated SpEL expression */
  expression: string;

  /** Strategy used */
  strategy: StrategyType;

  /** Confidence (0-1) */
  confidence: number;

  /** Strategy-related metadata */
  metadata: StrategyMetadata;

  /** Generation latency (ms) */
  latencyMs: number;
}

export interface StrategyMetadata {
  /** Matched pattern ID (pattern strategy only) */
  patternId?: string;

  /** Clause texts, when a compound sentence was decomposed */
  clauses?: string[];

  /** Intent type (template strategy only) */
  intent?: string;

  /** Template name (template strategy only) */
  templateName?: string;

  /** Generated template expression (template strategy only) */
  templateExpression?: string;

  /** LLM Provider name (llm strategy only) */
  providerName?: string;

  /** LLM model (llm strategy only) */
  model?: string;

  /** Correction count (llm strategy + self-correction only) */
  corrections?: number;

  /** Raw LLM output (llm strategy only) */
  rawOutput?: string;
}

/** A compound sentence converted clause by clause. */
export interface DecomposedConversion {
  /** The joined expression, with every operand parenthesised. */
  expression: string;

  /** The clause texts, in order. */
  clauses: string[];

  /** The lowest confidence among the converted clauses. */
  confidence: number;
}

export interface StrategyRouterConfig {
  /** Pattern confidence threshold (default 0.7) */
  patternMinConfidence?: number;
  /** Template confidence threshold (default 0.6) */
  templateMinConfidence?: number;
  /** LLM confidence threshold (default 0.5) */
  llmMinConfidence?: number;
  /** Whether Self-Correction is enabled (default true) */
  enableSelfCorrection?: boolean;
  /** Maximum Self-Correction attempts (default 3) */
  maxCorrectionAttempts?: number;
  /** Lifecycle hooks, prompt enrichers and LLM middleware (optional) */
  extensions?: ExtensionConfig;
  /** Engine-level telemetry defaults applied to every generation call */
  telemetry?: TelemetryConfig;
}

/** Per-call overrides for settings the router normally takes from its config. */
export interface GenerateRuntimeOptions {
  /** Whether validation gates each layer (default true) */
  enableValidation?: boolean;
  /** Whether the LLM self-correction loop runs (default: router config) */
  enableSelfCorrection?: boolean;
  /** Language for the LLM prompt (default auto) */
  language?: 'zh' | 'en';
  /** Per-call telemetry, merged over engine-level defaults */
  telemetry?: TelemetryContext;
  /** Internal: session created by NL2SpelEngine; do not set directly */
  session?: ExtensionSession;
}

export class StrategyRouter {
  private readonly patternMatcher: PatternMatcher;
  private readonly intentClassifier: IntentClassifier;
  private readonly templateEngine: TemplateEngine;
  private readonly promptBuilder: PromptBuilder;
  private readonly validationPipeline: ValidationPipeline;
  private readonly autoFixer: AutoFixer;
  private readonly providerRegistry: ProviderRegistry;
  private readonly config: StrategyRouterConfig;
  private readonly extensionRunner: ExtensionRunner;

  constructor(providerRegistry: ProviderRegistry, config: StrategyRouterConfig = {}) {
    this.patternMatcher = new PatternMatcher(BUILTIN_PATTERNS);
    this.intentClassifier = new IntentClassifier();
    this.templateEngine = new TemplateEngine();
    this.promptBuilder = new PromptBuilder();
    this.validationPipeline = new ValidationPipeline();
    this.autoFixer = new AutoFixer();
    this.providerRegistry = providerRegistry;
    this.config = {
      patternMinConfidence: config.patternMinConfidence ?? 0.7,
      templateMinConfidence: config.templateMinConfidence ?? 0.6,
      llmMinConfidence: config.llmMinConfidence ?? 0.5,
      enableSelfCorrection: config.enableSelfCorrection ?? true,
      maxCorrectionAttempts: config.maxCorrectionAttempts ?? 3,
    };
    this.extensionRunner = new ExtensionRunner(config.extensions, config.telemetry);
  }

  /**
   * Create a per-generation extension session, or null when no extension and
   * no telemetry is configured (the zero-cost path).
   */
  public createExtensionSession(
    input: string,
    telemetry?: TelemetryContext,
  ): ExtensionSession | null {
    return this.extensionRunner.createSession(input, telemetry);
  }

  /**
   * Execute the full generation strategy routing
   */
  public async generate(
    nl: string,
    contextSchema?: ContextSchema,
    forceLLMProvider?: string,
    runtime: GenerateRuntimeOptions = {},
  ): Promise<StrategyResult> {
    const startTime = Date.now();
    const session = runtime.session ?? this.extensionRunner.createSession(nl, runtime.telemetry);
    const validationEnabled = runtime.enableValidation ?? true;
    const isValid = async (expression: string): Promise<boolean> => {
      if (!validationEnabled) return true;
      const validationStartedAt = Date.now();
      const validation = await this.validationPipeline.validate(expression, contextSchema);
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'validation.completed',
          attempt: 0,
          origin: 'candidate',
          expression,
          result: validation,
          durationMs: Date.now() - validationStartedAt,
        });
      }
      return validation.valid;
    };

    if (contextSchema) {
      this.templateEngine.setContext(contextSchema);
    }

    // ---------- Layer 0: Pattern Matching ----------
    // A compound sentence must be decomposed rather than matched whole, because
    // the comparison patterns match a prefix of their input: matching whole would
    // answer `金额大于1000且订单已确认` with `#amount > 1000` and silently drop
    // the second requirement.
    //
    // A pattern tagged `logic` or `elvis` is the exception. It expresses a
    // conjunction, a disjunction or a default value as a single SpEL expression,
    // so it does represent the whole sentence and is preferred over decomposition —
    // without this, `a and b` would be split into the clauses `a` and `b`, neither
    // of which any pattern converts.
    const isCompound = splitClauses(nl).length > 1;
    let clauseFailure: UnconvertibleClauseError | null = null;

    const wholeMatch = this.patternMatcher.match(nl);
    let wholeIsFaithful =
      wholeMatch.matched &&
      wholeMatch.confidence >= this.config.patternMinConfidence! &&
      (!isCompound || patternExpressesWholeSentence(wholeMatch.pattern));
    let wholeExpression = wholeMatch.spel!;
    if (wholeIsFaithful && patternJoinsClauses(wholeMatch.pattern)) {
      const regrouped = regroupClauses(nl);
      if (regrouped === null) {
        wholeIsFaithful = false;
      } else {
        wholeExpression = regrouped;
      }
    }

    if (wholeIsFaithful) {
      if (await isValid(wholeExpression)) {
        if (session) {
          await session.emit({
            ...eventBase(session.requestId),
            type: 'layer.pattern',
            matched: true,
            accepted: true,
            ...(wholeMatch.pattern ? { patternId: wholeMatch.pattern.id } : {}),
            confidence: wholeMatch.confidence,
          });
        }
        return {
          expression: wholeExpression,
          strategy: 'pattern',
          confidence: wholeMatch.confidence,
          metadata: { patternId: wholeMatch.pattern?.id },
          latencyMs: Date.now() - startTime,
        };
      }

      // Pattern result validation failed, try AutoFix
      try {
        const afResult = this.autoFixer.fix(wholeExpression);
        if (afResult.wasFixed && (await isValid(afResult.expression))) {
          if (session) {
            await session.emit({
              ...eventBase(session.requestId),
              type: 'layer.pattern',
              matched: true,
              accepted: true,
              ...(wholeMatch.pattern ? { patternId: wholeMatch.pattern.id } : {}),
              confidence: wholeMatch.confidence * 0.95,
            });
          }
          return {
            expression: afResult.expression,
            strategy: 'pattern',
            confidence: wholeMatch.confidence * 0.95,
            metadata: { patternId: wholeMatch.pattern?.id },
            latencyMs: Date.now() - startTime,
          };
        }
      } catch {
        // AutoFix failed, fall through to template/LLM layers
      }
    }

    if (session) {
      await session.emit({
        ...eventBase(session.requestId),
        type: 'layer.pattern',
        matched: wholeMatch.matched,
        accepted: false,
        ...(wholeMatch.pattern ? { patternId: wholeMatch.pattern.id } : {}),
        ...(wholeMatch.matched ? { confidence: wholeMatch.confidence } : {}),
      });
    }

    if (isCompound && !wholeIsFaithful) {
      let decomposition: DecomposedConversion | null = null;
      try {
        decomposition = this.decomposeClauses(nl);
      } catch (error) {
        if (!(error instanceof UnconvertibleClauseError)) throw error;
        clauseFailure = error;
      }

      if (decomposition && (await isValid(decomposition.expression))) {
        if (session) {
          await session.emit({
            ...eventBase(session.requestId),
            type: 'layer.decomposition',
            compound: true,
            clauseCount: decomposition.clauses.length,
            accepted: true,
            confidence: decomposition.confidence,
          });
        }
        return {
          expression: decomposition.expression,
          strategy: 'pattern',
          confidence: decomposition.confidence,
          metadata: { clauses: decomposition.clauses },
          latencyMs: Date.now() - startTime,
        };
      }
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'layer.decomposition',
          compound: true,
          ...(decomposition
            ? {
                clauseCount: decomposition.clauses.length,
                confidence: decomposition.confidence,
              }
            : {}),
          accepted: false,
        });
      }
      // A clause that could not be converted, or a joined expression that did not
      // validate, must NOT fall back to a whole-sentence match by a non-`logic`
      // pattern: that match is the truncation this stage exists to prevent. The
      // remaining layers are offered the whole sentence instead, and
      // `clauseFailure` is surfaced if they cannot answer either.
    }

    // ---------- Layer 1: Template ----------
    const intentResult = this.intentClassifier.classify(nl);
    let templateResult: TemplateResult | null = null;
    try {
      templateResult = this.templateEngine.generate(nl, intentResult);
    } catch {
      // Template generation failed, fall through to LLM fallback
    }

    if (
      templateResult &&
      templateResult.confidence >= this.config.templateMinConfidence! &&
      templateResult.unfilledSlots.length === 0 &&
      (await isValid(templateResult.expression))
    ) {
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'layer.template',
          matched: true,
          accepted: true,
          templateName: templateResult.templateName,
          confidence: templateResult.confidence,
          unfilledSlots: 0,
        });
      }
      return {
        expression: templateResult.expression,
        strategy: 'template',
        confidence: templateResult.confidence,
        metadata: {
          intent: templateResult.intent,
          templateName: templateResult.templateName,
          templateExpression: templateResult.expression,
        },
        latencyMs: Date.now() - startTime,
      };
    }

    if (session) {
      await session.emit({
        ...eventBase(session.requestId),
        type: 'layer.template',
        matched: templateResult !== null,
        accepted: false,
        ...(templateResult
          ? {
              templateName: templateResult.templateName,
              confidence: templateResult.confidence,
              unfilledSlots: templateResult.unfilledSlots.length,
            }
          : {}),
      });
    }

    // ---------- Layer 2: LLM ----------
    // Build prompt
    const builtPrompt = this.promptBuilder.build(
      nl,
      contextSchema,
      runtime.language ? { language: runtime.language } : {},
    );
    let prompt: LLMPrompt = builtPrompt;
    if (session) {
      const enriched = await session.enrichPrompt({
        phase: 'initial',
        attempt: 0,
        input: nl,
        contextSchema,
        prompt: builtPrompt,
      });
      prompt = enriched.prompt;
    }

    // Get available providers
    let providers = await this.providerRegistry.getPrioritized();

    // If a specific provider is forced, use it first
    if (forceLLMProvider) {
      const forced = providers.find((p) => p.name === forceLLMProvider);
      if (forced) {
        providers = [forced, ...providers.filter((p) => p !== forced)];
      }
    }

    if (providers.length === 0) {
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'layer.llm',
          providerCount: 0,
          providersTried: [],
        });
      }
      // A compound sentence whose clauses could not all be converted is reported
      // as such: that is more useful than "no providers", and it is the honest
      // statement of why no rule can be produced.
      throw (
        clauseFailure ?? codedError(NL2SPEL_ERROR_CODES.NO_PROVIDER, 'No LLM providers available')
      );
    }

    if (session) {
      await session.emit({
        ...eventBase(session.requestId),
        type: 'layer.llm',
        providerCount: providers.length,
        providersTried: providers.map((p) => p.name),
      });
    }

    let lastError: Error | null = null;

    for (const provider of providers) {
      try {
        const response = await this.invokeProvider(
          session,
          provider,
          prompt,
          { timeout: 30000 },
          0,
        );

        let expression = response.text.trim();
        let corrections = 0;

        // Self-Correction loop
        const selfCorrectionEnabled =
          runtime.enableSelfCorrection ?? this.config.enableSelfCorrection;
        if (selfCorrectionEnabled && contextSchema) {
          const correctionLoop = new SelfCorrectionLoop(
            {
              maxAttempts: this.config.maxCorrectionAttempts,
            },
            this.validationPipeline,
          );
          const hooks: SelfCorrectionHooks | undefined = session
            ? {
                onValidation: async (sample) => {
                  await session.emit({
                    ...eventBase(session.requestId),
                    type: 'validation.completed',
                    attempt: sample.attempt,
                    origin: sample.origin,
                    expression: sample.expression,
                    result: sample.result,
                    durationMs: sample.durationMs,
                  });
                },
                enrichPrompt: async (sample) => {
                  const enriched = await session.enrichPrompt({
                    phase: 'correction',
                    attempt: sample.attempt,
                    input: nl,
                    contextSchema,
                    prompt: sample.prompt,
                    previousOutput: sample.previousOutput,
                    validationErrors: sample.validationErrors,
                  });
                  return enriched.prompt;
                },
              }
            : undefined;
          const correctionResult = await correctionLoop.correct(
            expression,
            contextSchema,
            (correctionPrompt, attempt) =>
              this.invokeProvider(session, provider, correctionPrompt, undefined, attempt),
            prompt,
            hooks,
          );
          expression = correctionResult.expression;
          corrections = correctionResult.correctionAttempts;
          if (session) {
            await session.emit({
              ...eventBase(session.requestId),
              type: 'self-correction.completed',
              corrected: correctionResult.valid && correctionResult.correctionAttempts > 0,
              attempts: correctionResult.correctionAttempts,
              logs: correctionResult.corrections,
            });
          }
        }

        return {
          expression,
          strategy: 'llm-api',
          confidence: 0.8,
          metadata: {
            providerName: provider.name,
            model: response.model,
            corrections,
            rawOutput: response.text,
          },
          latencyMs: Date.now() - startTime,
        };
      } catch (err) {
        lastError = err as Error;
        // Try next provider
        continue;
      }
    }

    // All providers failed
    throw codedError(
      NL2SPEL_ERROR_CODES.ALL_PROVIDERS_FAILED,
      `All LLM providers failed. Last error: ${lastError?.message ?? 'Unknown'}`,
    );
  }

  /**
   * Invoke one provider call, routed through LLM middleware when a session is
   * active. Without a session the provider is called directly.
   */
  private invokeProvider(
    session: ExtensionSession | null,
    provider: LLMProvider,
    prompt: LLMPrompt,
    generateOptions: LLMGenerateOptions | undefined,
    attempt: number,
  ): Promise<LLMResponse> {
    if (!session) return provider.generate(prompt, generateOptions);
    return session.callProvider({
      provider,
      prompt,
      generateOptions: generateOptions ?? {},
      attempt,
    });
  }

  /**
   * Get PatternMatcher (for external testing/debugging)
   */
  /**
   * Convert a sentence that joins its clauses with a logical connector.
   *
   * Returns `null` when `nl` has no top-level connector, in which case the caller
   * should use its ordinary single-pass conversion. Throws
   * {@link UnconvertibleClauseError} when a clause cannot be converted, so the
   * caller can refuse instead of emitting a partial rule.
   */
  public decomposeClauses(nl: string): DecomposedConversion | null {
    if (splitClauses(nl).length <= 1) return null;

    const confidences: number[] = [];
    const convert = (clause: string): string | null => {
      const result = this.patternMatcher.match(clause);
      if (!result.matched || result.confidence < this.config.patternMinConfidence!) {
        return null;
      }
      confidences.push(result.confidence);
      return result.spel!;
    };

    // splitClauses was already found to return more than one clause above, and
    // decompose splits the same input with the same rule, so it cannot return
    // null here.
    const decomposition = decompose(nl, convert)!;

    return {
      expression: decomposition.expression,
      clauses: decomposition.clauses,
      // Every non-empty clause was converted, and an all-empty split throws
      // UnconvertibleClauseError, so at least one confidence was recorded.
      confidence: Math.min(...confidences),
    };
  }

  public getPatternMatcher(): PatternMatcher {
    return this.patternMatcher;
  }

  /**
   * Get TemplateEngine
   */
  public getTemplateEngine(): TemplateEngine {
    return this.templateEngine;
  }

  /**
   * Get PromptBuilder
   */
  public getPromptBuilder(): PromptBuilder {
    return this.promptBuilder;
  }

  /**
   * Set SpelEvaluator for validation pipeline.
   * Must be called before generate() if parse-level validation is needed.
   */
  public setEvaluator(evaluator: SpelEvaluator): void {
    this.validationPipeline.setEvaluator(evaluator);
  }
}
