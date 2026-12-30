import {
  StrategyRouter,
  type StrategyRouterConfig,
  type StrategyMetadata,
} from '../strategy/strategy-router.js';
import { ProviderRegistry } from '../provider/provider-registry.js';
import type { LLMProvider } from '../provider/llm-provider.js';
import type { PatternDefinition } from '../pattern/pattern-definition.js';
import {
  splitClauses,
  patternExpressesWholeSentence,
  patternJoinsClauses,
  regroupClauses,
} from '../pattern/clause-splitter.js';
import type { PatternMatchResult } from '../pattern/pattern-matcher.js';
import { IntentClassifier } from '../template/intent-classifier.js';
import type { IntentResult } from '../template/intent-classifier.js';
import { ContextExtractor } from '../context/context-extractor.js';
import type { ContextSchema, SpelEvaluator } from '@agentix-e/spel-ts';
import { eventBase, serializeError } from '../extensions/events.js';
import type { ExtensionSession } from '../extensions/runner.js';
import type { GenerationFailedStage, TelemetryContext } from '../extensions/types.js';
import { NL2SPEL_ERROR_CODES, codedError } from '../utils/error-codes.js';

export interface GenerateOptions {
  /** Context Schema (optional) */
  contextSchema?: ContextSchema;

  /** Raw context object (auto-extracted to ContextSchema) */
  context?: {
    rootObject?: unknown;
    rootName?: string;
    variables?: Record<
      string,
      { type: string; value?: unknown; description?: string; nullable?: boolean }
    >;
    beans?: Array<{ name: string; type: string; description?: string }>;
    types?: Array<{ name: string; className?: string; description?: string }>;
  };

  /** Force using a specific LLM Provider */
  preferredProvider?: string;

  /** Minimum confidence threshold (default 0.5) */
  minConfidence?: number;

  /** Offline only (Pattern + Template, no LLM calls) */
  offlineOnly?: boolean;

  /** Whether validation is enabled (default true) */
  enableValidation?: boolean;

  /** Whether self-correction is enabled (default true) */
  enableSelfCorrection?: boolean;

  /** Language (default auto-detect) */
  language?: 'zh' | 'en';

  /** Whether to return debug information */
  debug?: boolean;

  /**
   * Per-call telemetry: `attributes` for spans/logs (high cardinality allowed),
   * `dimensions` for metrics (low cardinality). A configured value also turns on
   * request-id generation for this call.
   */
  telemetry?: TelemetryContext;
}

export interface GenerateResult {
  /** Generated SpEL expression */
  expression: string;

  /** Strategy used */
  strategy: string;

  /** Confidence (0-1) */
  confidence: number;

  /** Generation latency (ms) */
  latencyMs: number;

  /** Debug info (only when debug=true) */
  debugInfo?: DebugInfo;
}

export interface DebugInfo {
  /** Pattern match result */
  patternMatch?: { matched: boolean; patternId?: string; spel?: string };

  /** Intent classification result */
  intent?: { primary: string; complexity: number };

  /** Template generation result */
  template?: { expression?: string; templateName?: string };

  /** LLM Provider info */
  provider?: { name: string; model: string };

  /** Self-correction info */
  corrections?: { attempts: number };
}

export interface ExplainResult {
  /** Input text */
  input: string;

  /** Strategy used */
  strategy: string;

  /** Intent information */
  intent: {
    primary: string;
    complexity: number;
    all: Array<{ intent: string; confidence: number }>;
  };

  /** Whether pattern was matched */
  patternMatched: boolean;

  /** Matched Pattern ID */
  patternId?: string;

  /** Final expression */
  expression: string;

  /** All possible expressions (from different strategies) */
  alternatives: string[];
}

/** Default minimum confidence for a returned expression. */
const DEFAULT_MIN_CONFIDENCE = 0.5;

export class NL2SpelEngine {
  private readonly router: StrategyRouter;
  private readonly providerRegistry: ProviderRegistry;
  private readonly config: StrategyRouterConfig;
  private evaluatorInstance: SpelEvaluator | null = null;

  constructor(config: StrategyRouterConfig = {}) {
    this.providerRegistry = new ProviderRegistry();
    this.router = new StrategyRouter(this.providerRegistry, config);
    this.config = config;
  }

  /**
   * Register an LLM Provider
   */
  public registerProvider(provider: LLMProvider): void {
    this.providerRegistry.register(provider);
  }

  /**
   * Unregister an LLM Provider
   */
  public unregisterProvider(name: string): void {
    this.providerRegistry.unregister(name);
  }

  /**
   * Register a custom Pattern
   */
  public registerPattern(pattern: PatternDefinition): void {
    this.router.getPatternMatcher().register(pattern);
  }

  /**
   * Set SpelEvaluator for validation pipeline.
   * Must be called before generate() if parse-level validation is required.
   */
  public setSpelEvaluator(evaluator: SpelEvaluator): void {
    this.evaluatorInstance = evaluator;
    this.router.setEvaluator(evaluator);
  }

  /**
   * Extract ContextSchema from raw context object
   */
  public extractContextSchema(context: NonNullable<GenerateOptions['context']>): ContextSchema {
    const extractor = new ContextExtractor();
    return extractor.extract(context);
  }

  /**
   * Core generation API
   */
  public async generate(nl: string, options: GenerateOptions = {}): Promise<GenerateResult> {
    const startTime = Date.now();
    const session = this.router.createExtensionSession(nl, options.telemetry);
    let stage: GenerationFailedStage = 'route';

    try {
      // Build ContextSchema — priority: explicit > evaluator > raw context
      let contextSchema = options.contextSchema;
      if (!contextSchema && this.evaluatorInstance) {
        const schema = await Promise.resolve(this.evaluatorInstance.getContextSchema());
        if (schema) contextSchema = schema;
      }
      if (!contextSchema && options.context) {
        const extractor = new ContextExtractor();
        contextSchema = extractor.extract(options.context);
      }

      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'generation.start',
          input: nl,
          options: {
            offlineOnly: options.offlineOnly ?? false,
            enableValidation: options.enableValidation ?? true,
            enableSelfCorrection: options.enableSelfCorrection,
            language: options.language,
            contextSchemaProvided: contextSchema !== undefined,
          },
        });
      }

      // Offline mode
      if (options.offlineOnly) {
        stage = 'offline';
        const offlineResult = await this.generateOffline(
          nl,
          contextSchema,
          options,
          startTime,
          session,
        );
        await this.emitCompleted(session, offlineResult);
        return offlineResult;
      }

      // Route generation
      const result = await this.router.generate(nl, contextSchema, options.preferredProvider, {
        enableValidation: options.enableValidation,
        enableSelfCorrection: options.enableSelfCorrection,
        language: options.language,
        session: session ?? undefined,
      });

      stage = 'finalize';
      const finalized = this.finalize(
        nl,
        result.expression,
        result.strategy,
        result.confidence,
        result.metadata,
        options,
        startTime,
        contextSchema,
      );
      await this.emitCompleted(session, finalized);
      return finalized;
    } catch (error) {
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'generation.failed',
          stage,
          error: serializeError(error),
        });
      }
      throw error;
    }
  }

  /**
   * Emit the completion event for a finalized result.
   */
  private async emitCompleted(
    session: ExtensionSession | null,
    result: GenerateResult,
  ): Promise<void> {
    if (!session) return;
    await session.emit({
      ...eventBase(session.requestId),
      type: 'generation.completed',
      expression: result.expression,
      strategy: result.strategy,
      confidence: result.confidence,
      latencyMs: result.latencyMs,
    });
  }

  /**
   * Offline generation — pattern and template layers only.
   */
  private async generateOffline(
    nl: string,
    contextSchema: ContextSchema | undefined,
    options: GenerateOptions,
    startTime: number,
    session: ExtensionSession | null,
  ): Promise<GenerateResult> {
    const patternMatcher = this.router.getPatternMatcher();
    const patternResult = patternMatcher.match(nl);
    const patternMinConfidence = this.config.patternMinConfidence ?? 0.7;
    const templateMinConfidence = this.config.templateMinConfidence ?? 0.6;

    // A compound sentence is decomposed rather than matched whole, because the
    // comparison patterns match a prefix of their input: matching whole would
    // answer `金额大于1000且订单已确认` with `#amount > 1000` and silently drop
    // the second requirement. A pattern tagged `logic` or `elvis` expresses the
    // whole sentence already, so it is preferred over decomposition.
    const isCompound = splitClauses(nl).length > 1;
    const wholeIsFaithful =
      patternResult.matched &&
      patternResult.confidence >= patternMinConfidence &&
      (!isCompound || patternExpressesWholeSentence(patternResult.pattern));

    if (isCompound && !wholeIsFaithful) {
      // Throws UnconvertibleClauseError, naming the clause it could not convert,
      // rather than returning a partial rule.
      const decomposition = this.router.decomposeClauses(nl);
      if (decomposition) {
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
        return this.finalize(
          nl,
          decomposition.expression,
          'pattern',
          decomposition.confidence,
          { clauses: decomposition.clauses },
          options,
          startTime,
          contextSchema,
        );
      }
      // A null result would mean no top-level connector after all, which
      // `isCompound` has already ruled out. Falling through to the ordinary
      // handling below is the safe answer regardless: refusing to answer is
      // never worse than answering with a truncated rule.
    }

    if (wholeIsFaithful) {
      let expression = patternResult.spel!;
      if (patternJoinsClauses(patternResult.pattern)) {
        // The logic patterns capture raw operands and emit them in their own
        // order. Regrouping from the top-level connectors applies SpEL
        // precedence (`and` binds tighter than `or`) and refuses a match that
        // only exists inside parentheses, such as `!(a and b)`.
        const regrouped = regroupClauses(nl);
        if (regrouped === null) {
          throw codedError(
            NL2SPEL_ERROR_CODES.OFFLINE_UNMATCHED,
            'Cannot generate expression offline: no pattern or template matched.',
          );
        }
        expression = regrouped;
      }
      if (session) {
        await session.emit({
          ...eventBase(session.requestId),
          type: 'layer.pattern',
          matched: true,
          accepted: true,
          ...(patternResult.pattern ? { patternId: patternResult.pattern.id } : {}),
          confidence: patternResult.confidence,
        });
      }
      return this.finalize(
        nl,
        expression,
        'pattern',
        patternResult.confidence,
        { patternId: patternResult.pattern?.id },
        options,
        startTime,
        contextSchema,
      );
    }

    if (session) {
      await session.emit({
        ...eventBase(session.requestId),
        type: 'layer.pattern',
        matched: patternResult.matched,
        accepted: false,
        ...(patternResult.pattern ? { patternId: patternResult.pattern.id } : {}),
        ...(patternResult.matched ? { confidence: patternResult.confidence } : {}),
      });
    }

    const classifier = new IntentClassifier();
    const intentResult = classifier.classify(nl);
    const templateEngine = this.router.getTemplateEngine();
    if (contextSchema) templateEngine.setContext(contextSchema);
    const templateResult = templateEngine.generate(nl, intentResult);

    // A template with unfilled slots is a question for the LLM, not an answer:
    // emitting `(${left}) and (${right})` would be a rule the caller cannot run.
    if (
      templateResult &&
      templateResult.unfilledSlots.length === 0 &&
      templateResult.confidence >= templateMinConfidence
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
      return this.finalize(
        nl,
        templateResult.expression,
        'template',
        templateResult.confidence,
        {
          intent: templateResult.intent,
          templateName: templateResult.templateName,
          templateExpression: templateResult.expression,
        },
        options,
        startTime,
        contextSchema,
      );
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

    throw codedError(
      NL2SPEL_ERROR_CODES.OFFLINE_UNMATCHED,
      'Cannot generate expression offline: no pattern or template matched.',
    );
  }

  /**
   * Apply the caller's confidence floor and attach debug information when
   * requested.
   */
  private finalize(
    nl: string,
    expression: string,
    strategy: string,
    confidence: number,
    metadata: StrategyMetadata,
    options: GenerateOptions,
    startTime: number,
    _contextSchema?: ContextSchema,
  ): GenerateResult {
    const minConfidence = options.minConfidence ?? DEFAULT_MIN_CONFIDENCE;
    if (confidence < minConfidence) {
      throw codedError(
        NL2SPEL_ERROR_CODES.LOW_CONFIDENCE,
        `Generated expression confidence ${confidence} is below the minimum ${minConfidence}.`,
      );
    }

    const result: GenerateResult = {
      expression,
      strategy,
      confidence,
      latencyMs: Date.now() - startTime,
    };

    if (options.debug) {
      result.debugInfo = this.buildDebugInfo(nl, metadata);
    }

    return result;
  }

  /**
   * Build the debug record for a completed generation.
   */
  private buildDebugInfo(nl: string, metadata: StrategyMetadata): DebugInfo {
    const classifier = new IntentClassifier();
    const intentResult = classifier.classify(nl);
    const patternMatcher = this.router.getPatternMatcher();
    const patternResult: PatternMatchResult = patternMatcher.match(nl);

    const info: DebugInfo = {
      patternMatch: {
        matched: patternResult.matched,
        ...(patternResult.pattern ? { patternId: patternResult.pattern.id } : {}),
        ...(patternResult.spel ? { spel: patternResult.spel } : {}),
      },
      intent: {
        primary: intentResult.primaryIntent,
        complexity: intentResult.complexity,
      },
    };

    if (metadata.templateName) {
      info.template = {
        expression: metadata.templateExpression,
        templateName: metadata.templateName,
      };
    }
    if (metadata.providerName) {
      info.provider = {
        name: metadata.providerName,
        model: metadata.model ?? '',
      };
    }
    if (metadata.corrections !== undefined) {
      info.corrections = { attempts: metadata.corrections };
    }

    return info;
  }

  /**
   * Batch generation
   */
  public async generateBatch(
    nls: string[],
    options: GenerateOptions = {},
  ): Promise<GenerateResult[]> {
    return Promise.all(nls.map((nl) => this.generate(nl, options)));
  }

  /**
   * Debug explanation
   */
  public async explain(nl: string, options: GenerateOptions = {}): Promise<ExplainResult> {
    const classifier = new IntentClassifier();
    const intentResult: IntentResult = classifier.classify(nl);
    const patternMatcher = this.router.getPatternMatcher();
    const patternResult = patternMatcher.match(nl);
    const allPatternResults = patternMatcher.matchAll(nl, 5);

    const result = await this.generate(nl, { ...options });

    return {
      input: nl,
      strategy: result.strategy,
      intent: {
        primary: intentResult.primaryIntent,
        complexity: intentResult.complexity,
        all: intentResult.intents,
      },
      patternMatched: patternResult.matched,
      patternId: patternResult.pattern?.id,
      expression: result.expression,
      alternatives: allPatternResults.filter((r) => r.spel).map((r) => r.spel!),
    };
  }
}
