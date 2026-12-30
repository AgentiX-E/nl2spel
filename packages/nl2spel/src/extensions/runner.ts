import type { ContextSchema } from '@agentix-e/spel-ts';
import type {
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
} from '../provider/llm-provider.js';
import type { ValidationError } from '../validation/validation-pipeline.js';
import { eventBase } from './events.js';
import {
  generateRequestId,
  MAX_TELEMETRY_ATTRIBUTES,
  resolveTelemetry,
  sanitizeTelemetry,
} from './telemetry.js';
import type {
  ExtensionConfig,
  ExtensionDiagnosticHandler,
  ExtensionDiagnosticKind,
  GenerationContext,
  GenerationEvent,
  GenerationHooks,
  LLMCallContext,
  LLMCallMiddleware,
  PromptEnricher,
  PromptEnrichmentContext,
  PromptPatch,
  ResolvedTelemetry,
  TelemetryConfig,
  TelemetryContext,
  TelemetryValue,
} from './types.js';

// ============================================================
// Enrichment and provider call shapes
// ============================================================

export interface PromptEnrichmentInput {
  readonly phase: 'initial' | 'correction';
  readonly attempt: number;
  readonly input: string;
  readonly contextSchema?: ContextSchema;
  readonly prompt: LLMPrompt;
  readonly previousOutput?: string;
  readonly validationErrors?: readonly ValidationError[];
}

export interface AppliedEnricher {
  readonly name: string;
  readonly appendedChars: number;
}

export type SkippedEnricherReason = 'empty' | 'invalid' | 'error';

export interface SkippedEnricher {
  readonly name: string;
  readonly reason: SkippedEnricherReason;
}

export interface PromptEnrichmentResult {
  /** The enriched prompt, or the input prompt unchanged when nothing applied. */
  readonly prompt: LLMPrompt;
  readonly applied: readonly AppliedEnricher[];
  readonly skipped: readonly SkippedEnricher[];
  /** Validated trace/log attributes collected from applied patches. */
  readonly attributes: Readonly<Record<string, TelemetryValue>>;
}

export interface ProviderCallRequest {
  readonly provider: LLMProvider;
  readonly prompt: LLMPrompt;
  readonly generateOptions: LLMGenerateOptions;
  readonly attempt: number;
}

type SettledOutcome =
  | { readonly ok: true; readonly value: LLMResponse }
  | { readonly ok: false; readonly error: unknown };

// ============================================================
// Extension session
// ============================================================

/**
 * Per-generation view of the configured extensions and telemetry. Created only
 * when extensions or telemetry are configured; otherwise the engine never
 * creates one and the generation path runs unchanged.
 */
export class ExtensionSession {
  public readonly requestId: string;
  public readonly input: string;
  public readonly telemetry: ResolvedTelemetry;
  public readonly context: GenerationContext;

  private readonly hooks: readonly GenerationHooks[];
  private readonly promptEnrichers: readonly PromptEnricher[];
  private readonly middleware: readonly LLMCallMiddleware[];
  private readonly onDiagnostic?: ExtensionDiagnosticHandler;

  constructor(
    input: string,
    telemetry: ResolvedTelemetry,
    hooks: readonly GenerationHooks[],
    promptEnrichers: readonly PromptEnricher[],
    middleware: readonly LLMCallMiddleware[],
    onDiagnostic?: ExtensionDiagnosticHandler,
  ) {
    this.input = input;
    this.requestId = telemetry.requestId;
    this.telemetry = telemetry;
    this.context = { requestId: this.requestId, input, telemetry };
    this.hooks = hooks;
    this.promptEnrichers = promptEnrichers;
    this.middleware = middleware;
    if (onDiagnostic) this.onDiagnostic = onDiagnostic;
  }

  /** Report a non-fatal extension or telemetry problem. Never throws. */
  public diagnostic(kind: ExtensionDiagnosticKind, name: string, message: string): void {
    const handler = this.onDiagnostic;
    if (!handler) return;
    try {
      handler({ kind, name, message: truncate(message, 512), requestId: this.requestId });
    } catch {
      // A failing diagnostic sink must never affect generation.
    }
  }

  /** Invoke every hook in registration order, awaiting each; failures are isolated. */
  public async emit(event: GenerationEvent): Promise<void> {
    for (const hook of this.hooks) {
      try {
        await hook.onEvent(event, this.context);
      } catch (error) {
        this.diagnostic('hook', hook.name, errorMessage(error));
      }
    }
  }

  /**
   * Run every prompt enricher in registration order and append their patches
   * to the user prompt. An empty result returns the original prompt object.
   */
  public async enrichPrompt(input: PromptEnrichmentInput): Promise<PromptEnrichmentResult> {
    if (this.promptEnrichers.length === 0) {
      return { prompt: input.prompt, applied: [], skipped: [], attributes: {} };
    }

    const applied: AppliedEnricher[] = [];
    const skipped: SkippedEnricher[] = [];
    const blocks: string[] = [];
    const rawAttributes: Record<string, unknown> = {};

    const context: PromptEnrichmentContext = {
      requestId: this.requestId,
      phase: input.phase,
      attempt: input.attempt,
      input: input.input,
      prompt: input.prompt,
      ...(input.contextSchema !== undefined ? { contextSchema: input.contextSchema } : {}),
      ...(input.previousOutput !== undefined ? { previousOutput: input.previousOutput } : {}),
      ...(input.validationErrors !== undefined ? { validationErrors: input.validationErrors } : {}),
    };

    for (const enricher of this.promptEnrichers) {
      let patch: PromptPatch | undefined | null;
      try {
        patch = await enricher.enrich(context);
      } catch (error) {
        this.diagnostic('enricher', enricher.name, errorMessage(error));
        skipped.push({ name: enricher.name, reason: 'error' });
        continue;
      }

      if (patch === undefined || patch === null) {
        skipped.push({ name: enricher.name, reason: 'empty' });
        continue;
      }
      if (typeof patch !== 'object' || typeof patch.append !== 'string') {
        this.diagnostic(
          'enricher',
          enricher.name,
          'Enricher returned a patch without a string append field.',
        );
        skipped.push({ name: enricher.name, reason: 'invalid' });
        continue;
      }
      if (patch.append.trim().length === 0) {
        skipped.push({ name: enricher.name, reason: 'empty' });
        continue;
      }

      blocks.push(patch.append);
      applied.push({ name: enricher.name, appendedChars: patch.append.length });
      if (patch.attributes && typeof patch.attributes === 'object') {
        Object.assign(rawAttributes, patch.attributes);
      }
    }

    const sanitized = sanitizeTelemetry(rawAttributes, 'attributes', MAX_TELEMETRY_ATTRIBUTES);
    for (const issue of sanitized.issues) {
      this.diagnostic(
        'telemetry',
        `prompt.attributes.${issue.key}`,
        `Dropped patch attribute "${issue.key}" (${issue.reason}).`,
      );
    }
    const attributes = sanitized.entries;

    const prompt: LLMPrompt =
      blocks.length === 0
        ? input.prompt
        : { ...input.prompt, user: [input.prompt.user, ...blocks].join('\n\n') };

    await this.emit({
      ...eventBase(this.requestId),
      type: 'prompt.enriched',
      phase: input.phase,
      attempt: input.attempt,
      applied,
      skipped,
      ...(Object.keys(attributes).length > 0 ? { attributes } : {}),
    });

    return { prompt, applied, skipped, attributes };
  }

  /**
   * Execute one provider call through the middleware onion. Failures inside
   * middleware are isolated: the provider outcome — success or its exact error
   * — always wins, and the provider is called at most once.
   */
  public async callProvider(request: ProviderCallRequest): Promise<LLMResponse> {
    const startedAt = Date.now();
    const operationId = `${this.requestId}:llm:${request.attempt}:${request.provider.name}`;
    const context: LLMCallContext = {
      requestId: this.requestId,
      operationId,
      attempt: request.attempt,
      providerName: request.provider.name,
      prompt: request.prompt,
      generateOptions: request.generateOptions,
      ...(request.generateOptions.model !== undefined
        ? { model: request.generateOptions.model }
        : {}),
    };

    const state: { outcome: SettledOutcome | null } = { outcome: null };
    const base = async (): Promise<LLMResponse> => {
      if (state.outcome) {
        throw new Error('LLM middleware invoked the provider call more than once.');
      }
      try {
        const value = await request.provider.generate(request.prompt, request.generateOptions);
        state.outcome = { ok: true, value };
        return value;
      } catch (error) {
        state.outcome = { ok: false, error };
        throw error;
      }
    };

    let response: LLMResponse | undefined;
    let failure: unknown;
    let failed = false;

    const noopContext = context;
    if (this.middleware.length === 0) {
      try {
        response = await base();
      } catch (error) {
        failure = error;
        failed = true;
      }
    } else {
      const execute = async (index: number): Promise<LLMResponse> => {
        if (index >= this.middleware.length) return base();
        const middleware = this.middleware[index]!;
        const call = async (
          prompt: Readonly<LLMPrompt>,
          options: Readonly<LLMGenerateOptions>,
        ): Promise<LLMResponse> => {
          if (prompt !== request.prompt || options !== request.generateOptions) {
            this.diagnostic(
              'middleware',
              middleware.name,
              'Middleware altered the prompt or options; the original request was used.',
            );
          }
          return execute(index + 1);
        };
        return middleware.wrap(call, noopContext);
      };

      try {
        response = await execute(0);
        const outcome = state.outcome as SettledOutcome | null;
        if (!outcome) {
          this.diagnostic(
            'middleware',
            'middleware',
            'Middleware returned without calling the provider; the provider was called directly.',
          );
          try {
            response = await base();
          } catch (baseError) {
            failure = baseError;
            failed = true;
          }
        } else if (!outcome.ok) {
          // The provider failed and a middleware swallowed the error: the
          // provider error still wins.
          failure = outcome.error;
          failed = true;
        } else if (response !== outcome.value) {
          this.diagnostic(
            'middleware',
            'middleware',
            'Middleware altered the returned response; the provider response was used.',
          );
          response = outcome.value;
        }
      } catch (error) {
        const outcome = state.outcome as SettledOutcome | null;
        if (outcome) {
          if (outcome.ok) {
            this.diagnostic(
              'middleware',
              'middleware',
              `Middleware failed after the provider returned: ${errorMessage(error)}`,
            );
            response = outcome.value;
          } else {
            if (outcome.error !== error) {
              this.diagnostic(
                'middleware',
                'middleware',
                `Middleware replaced the provider error: ${errorMessage(error)}`,
              );
            }
            failure = outcome.error;
            failed = true;
          }
        } else {
          this.diagnostic(
            'middleware',
            'middleware',
            `Middleware failed before calling the provider: ${errorMessage(error)}`,
          );
          try {
            response = await base();
          } catch (baseError) {
            failure = baseError;
            failed = true;
          }
        }
      }
    }

    const durationMs = Date.now() - startedAt;
    if (failed) {
      await this.emit({
        ...eventBase(this.requestId),
        type: 'llm.call',
        operationId,
        providerName: request.provider.name,
        attempt: request.attempt,
        durationMs,
        success: false,
        errorType: errorName(failure),
        prompt: request.prompt,
        ...(context.model ? { model: context.model } : {}),
      });
      throw failure;
    }

    const completed = response!;
    await this.emit({
      ...eventBase(this.requestId),
      type: 'llm.call',
      operationId,
      providerName: request.provider.name,
      model: completed.model,
      attempt: request.attempt,
      durationMs,
      success: true,
      finishReason: completed.finishReason,
      usage: completed.usage,
      prompt: request.prompt,
      responseText: completed.text,
    });
    return completed;
  }
}

// ============================================================
// Runner
// ============================================================

/**
 * Holds the engine-level extension configuration and creates one session per
 * generation call when extensions or telemetry are configured.
 */
export class ExtensionRunner {
  private readonly hooks: readonly GenerationHooks[];
  private readonly promptEnrichers: readonly PromptEnricher[];
  private readonly middleware: readonly LLMCallMiddleware[];
  private readonly onDiagnostic?: ExtensionDiagnosticHandler;
  private readonly telemetryDefaults?: TelemetryConfig;

  constructor(config: ExtensionConfig = {}, telemetryDefaults?: TelemetryConfig) {
    this.hooks = config.hooks ?? [];
    this.promptEnrichers = config.promptEnrichers ?? [];
    this.middleware = config.llmMiddleware ?? [];
    if (config.onDiagnostic) this.onDiagnostic = config.onDiagnostic;
    if (telemetryDefaults) this.telemetryDefaults = telemetryDefaults;
  }

  /** Whether any hook, enricher or middleware is registered. */
  public get active(): boolean {
    return this.hooks.length > 0 || this.promptEnrichers.length > 0 || this.middleware.length > 0;
  }

  /**
   * Create a session, or return `null` when nothing is configured so the caller
   * can keep the zero-cost path.
   */
  public createSession(input: string, telemetry?: TelemetryContext): ExtensionSession | null {
    const configured =
      this.active || this.telemetryDefaults !== undefined || telemetry !== undefined;
    if (!configured) return null;

    const resolved = resolveTelemetry(this.telemetryDefaults, telemetry, generateRequestId());
    const session = new ExtensionSession(
      input,
      {
        requestId: resolved.requestId,
        attributes: resolved.attributes,
        dimensions: resolved.dimensions,
      },
      this.hooks,
      this.promptEnrichers,
      this.middleware,
      this.onDiagnostic,
    );
    for (const issue of resolved.issues) {
      session.diagnostic(
        'telemetry',
        `${issue.scope}.${issue.key}`,
        `Dropped ${issue.scope} key "${issue.key}" (${issue.reason}).`,
      );
    }
    return session;
  }
}

// ============================================================
// Helpers
// ============================================================

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorName(error: unknown): string {
  if (error instanceof Error) return truncate(error.name || 'Error', 64);
  if (typeof error === 'string') return truncate(error, 64);
  return 'Error';
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength ? value : `${value.slice(0, maxLength)}…`;
}
