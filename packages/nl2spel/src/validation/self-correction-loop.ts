import type { LLMPrompt, LLMResponse } from '../provider/llm-provider.js';
import { ValidationPipeline } from './validation-pipeline.js';
import type { ValidationError, ValidationResult } from './validation-pipeline.js';
import { AutoFixer } from './auto-fixer.js';
import type { ContextSchema } from '@agentix-e/spel-ts';

export interface SelfCorrectionResult {
  /** Final expression */
  expression: string;

  /** Whether validation passed */
  valid: boolean;

  /** Original LLM output */
  originalOutput: string;

  /** Number of correction attempts */
  correctionAttempts: number;

  /** Log of each correction round */
  corrections: CorrectionLog[];

  /** Total latency (ms) */
  totalLatencyMs: number;
}

export interface CorrectionLog {
  attempt: number;
  expression: string;
  valid: boolean;
  errorCount: number;
  warningCount: number;
  autoFixed: boolean;
  autoFixChanges: string[];
}

export interface SelfCorrectionConfig {
  /** Maximum correction attempts (default 3) */
  maxAttempts?: number;
  /** Minimum confidence threshold (default 0.7) */
  minConfidence?: number;
  /** Whether AutoFix is enabled (default true) */
  enableAutoFix?: boolean;
}

/** A validation result observed while the correction loop runs. */
export interface SelfCorrectionValidationSample {
  /** 0 for the initial output (and its AutoFix retry), 1..N for corrections. */
  readonly attempt: number;
  readonly origin: 'initial' | 'correction';
  readonly expression: string;
  readonly result: ValidationResult;
  /** Wall-clock duration of the validation run in milliseconds. */
  readonly durationMs: number;
}

/** The inputs available when a correction prompt has been built. */
export interface SelfCorrectionPromptSample {
  readonly attempt: number;
  readonly prompt: LLMPrompt;
  readonly previousOutput: string;
  readonly validationErrors: readonly ValidationError[];
}

/**
 * Optional observers for the correction loop. Both callbacks are fail-open:
 * a throwing observer never changes the correction outcome.
 */
export interface SelfCorrectionHooks {
  onValidation?(sample: SelfCorrectionValidationSample): void | Promise<void>;
  enrichPrompt?(sample: SelfCorrectionPromptSample): LLMPrompt | Promise<LLMPrompt>;
}

async function notifyValidation(
  hooks: SelfCorrectionHooks | undefined,
  sample: SelfCorrectionValidationSample,
): Promise<void> {
  if (!hooks?.onValidation) return;
  try {
    await hooks.onValidation(sample);
  } catch {
    // Observer failures never affect correction.
  }
}

export class SelfCorrectionLoop {
  private readonly pipeline: ValidationPipeline;
  private readonly autoFixer: AutoFixer;
  private readonly config: SelfCorrectionConfig;

  constructor(
    config: SelfCorrectionConfig = {},
    pipeline?: ValidationPipeline,
    autoFixer?: AutoFixer,
  ) {
    this.config = {
      maxAttempts: config.maxAttempts ?? 3,
      minConfidence: config.minConfidence ?? 0.7,
      enableAutoFix: config.enableAutoFix ?? true,
    };
    this.pipeline = pipeline ?? new ValidationPipeline();
    this.autoFixer = autoFixer ?? new AutoFixer();
  }

  /**
   * Execute the self-correction loop
   */
  public async correct(
    expression: string,
    contextSchema: ContextSchema,
    generateFn: (prompt: LLMPrompt, attempt: number) => Promise<LLMResponse>,
    originalPrompt: LLMPrompt,
    hooks?: SelfCorrectionHooks,
  ): Promise<SelfCorrectionResult> {
    const startTime = Date.now();
    const corrections: CorrectionLog[] = [];
    let currentExpression = expression;
    let valid = false;

    // Attempt 0: directly validate original output
    const initialStartedAt = Date.now();
    const initialResult = await this.pipeline.validate(currentExpression, contextSchema);
    await notifyValidation(hooks, {
      attempt: 0,
      origin: 'initial',
      expression: currentExpression,
      result: initialResult,
      durationMs: Date.now() - initialStartedAt,
    });

    if (initialResult.valid) {
      return {
        expression: currentExpression,
        valid: true,
        originalOutput: expression,
        correctionAttempts: 0,
        corrections,
        totalLatencyMs: Date.now() - startTime,
      };
    }

    // Attempt 0.5: try AutoFix
    if (this.config.enableAutoFix && initialResult.errors.length > 0) {
      const autoFixResult = this.autoFixer.fix(currentExpression);
      if (autoFixResult.wasFixed) {
        currentExpression = autoFixResult.expression;

        // Validate AutoFix result
        const afterFixStartedAt = Date.now();
        const afterFix = await this.pipeline.validate(currentExpression, contextSchema);
        await notifyValidation(hooks, {
          attempt: 0,
          origin: 'initial',
          expression: currentExpression,
          result: afterFix,
          durationMs: Date.now() - afterFixStartedAt,
        });

        corrections.push({
          attempt: 0,
          expression: currentExpression,
          valid: afterFix.valid,
          errorCount: afterFix.errors.length,
          warningCount: afterFix.warnings.length,
          autoFixed: true,
          autoFixChanges: autoFixResult.changes,
        });

        if (afterFix.valid) {
          return {
            expression: currentExpression,
            valid: true,
            originalOutput: expression,
            correctionAttempts: 1,
            corrections,
            totalLatencyMs: Date.now() - startTime,
          };
        }

        // AutoFix not sufficient, continue to LLM correction
      }
    }

    // Attempts 1..N: LLM regeneration
    for (let attempt = 1; attempt <= this.config.maxAttempts!; attempt++) {
      const lastValidation = await this.pipeline.validate(currentExpression, contextSchema);

      // Build correction prompt
      const errorDescriptions = lastValidation.errors
        .map((e) => `- [${e.code}] ${e.message}`)
        .join('\n');

      let correctionPrompt: LLMPrompt = {
        ...originalPrompt,
        user: [
          originalPrompt.user,
          '',
          '---',
          'The previous generated expression was INVALID. Please fix it:',
          `Expression: ${currentExpression}`,
          `Errors:\n${errorDescriptions}`,
          '---',
          'Generate ONLY the corrected SpEL expression, nothing else.',
        ].join('\n'),
      };

      if (hooks?.enrichPrompt) {
        try {
          correctionPrompt = await hooks.enrichPrompt({
            attempt,
            prompt: correctionPrompt,
            previousOutput: currentExpression,
            validationErrors: lastValidation.errors,
          });
        } catch {
          // Observer failures never affect correction.
        }
      }

      try {
        const response = await generateFn(correctionPrompt, attempt);
        currentExpression = response.text.trim();

        // Apply AutoFix again
        if (this.config.enableAutoFix) {
          const afResult = this.autoFixer.fix(currentExpression);
          if (afResult.wasFixed) {
            currentExpression = afResult.expression;
          }
        }

        const currentStartedAt = Date.now();
        const currentValidation = await this.pipeline.validate(currentExpression, contextSchema);
        await notifyValidation(hooks, {
          attempt,
          origin: 'correction',
          expression: currentExpression,
          result: currentValidation,
          durationMs: Date.now() - currentStartedAt,
        });

        corrections.push({
          attempt,
          expression: currentExpression,
          valid: currentValidation.valid,
          errorCount: currentValidation.errors.length,
          warningCount: currentValidation.warnings.length,
          autoFixed: false,
          autoFixChanges: [],
        });

        if (currentValidation.valid) {
          valid = true;
          break;
        }
      } catch (err) {
        corrections.push({
          attempt,
          expression: currentExpression,
          valid: false,
          errorCount: 1,
          warningCount: 0,
          autoFixed: false,
          autoFixChanges: [],
        });
      }
    }

    return {
      expression: currentExpression,
      valid,
      originalOutput: expression,
      correctionAttempts: corrections.filter((c) => c.attempt > 0).length,
      corrections,
      totalLatencyMs: Date.now() - startTime,
    };
  }
}
