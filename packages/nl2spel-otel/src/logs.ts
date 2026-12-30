import type { Context } from '@opentelemetry/api';
import { SeverityNumber } from '@opentelemetry/api-logs';
import type { LogAttributes, Logger, LoggerProvider } from '@opentelemetry/api-logs';
import type { InstrumentationScopeInfo } from './metrics.js';
import { SEMCONV } from './semconv.js';

/**
 * Structured log records for refusals, LLM errors, opt-in validation failures
 * and extension diagnostics. Every record carries its `event.name`; callers
 * pass the root span context where one exists so records correlate with traces.
 */
export class OtelLogs {
  private readonly logger: Logger;

  constructor(provider: LoggerProvider, scope: InstrumentationScopeInfo) {
    this.logger = provider.getLogger(scope.name, scope.version);
  }

  public refused(attributes: LogAttributes, context: Context | undefined): void {
    this.emit(
      SEMCONV.logs.refused,
      SeverityNumber.WARN,
      'WARN',
      'Generation refused',
      attributes,
      context,
    );
  }

  public llmError(attributes: LogAttributes, context: Context | undefined): void {
    this.emit(
      SEMCONV.logs.llmError,
      SeverityNumber.ERROR,
      'ERROR',
      'LLM call failed',
      attributes,
      context,
    );
  }

  public validationFailure(attributes: LogAttributes, context: Context | undefined): void {
    this.emit(
      SEMCONV.logs.validationFailure,
      SeverityNumber.WARN,
      'WARN',
      'Validation failed',
      attributes,
      context,
    );
  }

  public hookError(attributes: LogAttributes, context: Context | undefined): void {
    this.emit(
      SEMCONV.logs.hookError,
      SeverityNumber.WARN,
      'WARN',
      'Extension diagnostic',
      attributes,
      context,
    );
  }

  private emit(
    eventName: string,
    severityNumber: SeverityNumber,
    severityText: string,
    body: string,
    attributes: LogAttributes,
    context: Context | undefined,
  ): void {
    if (context !== undefined) {
      this.logger.emit({ eventName, severityNumber, severityText, body, attributes, context });
      return;
    }
    this.logger.emit({ eventName, severityNumber, severityText, body, attributes });
  }
}
