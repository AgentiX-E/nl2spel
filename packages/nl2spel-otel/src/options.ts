import { metrics, trace } from '@opentelemetry/api';
import type { MeterProvider, TracerProvider } from '@opentelemetry/api';
import { logs } from '@opentelemetry/api-logs';
import type { LoggerProvider } from '@opentelemetry/api-logs';
import { SEMCONV_REVISION } from './semconv.js';
import type { SemconvRevision } from './semconv.js';
import { OTEL_PACKAGE_VERSION } from './version.js';

/** Default instrumentation scope name for every signal. */
export const DEFAULT_INSTRUMENTATION_NAME = '@agentix-e/nl2spel-otel';

/**
 * Options for {@link createOtelExtensions}. Every provider is optional and
 * defaults to the OTel global provider; when no global provider is registered
 * the OTel API itself is a no-op.
 */
export interface OtelExtensionOptions {
  /** Explicit tracer provider; defaults to the global provider. */
  readonly tracerProvider?: TracerProvider;
  /** Explicit meter provider; defaults to the global provider. */
  readonly meterProvider?: MeterProvider;
  /** Explicit logger provider; defaults to the global provider. */
  readonly loggerProvider?: LoggerProvider;
  /** Instrumentation scope name; defaults to `@agentix-e/nl2spel-otel`. */
  readonly instrumentationName?: string;
  /** Instrumentation scope version; defaults to the package version. */
  readonly instrumentationVersion?: string;
  /**
   * Capture inputs, prompts and generated expressions on spans and logs.
   * Off by default: standard telemetry is metadata-only.
   */
  readonly captureContent?: boolean;
  /** Emit a WARN log record for every failed validation run. Off by default. */
  readonly logValidationFailures?: boolean;
  /**
   * Restrict host metric dimensions to these keys. Host attributes on spans
   * and logs are never affected by this allowlist.
   */
  readonly dimensionAllowlist?: readonly string[];
  /**
   * Pinned semantic-convention revision. Only the revision shipped by this
   * package is accepted; passing another value throws a `TypeError`.
   */
  readonly semconvRevision?: string;
}

/** Fully resolved options with providers and defaults applied. */
export interface ResolvedOtelOptions {
  readonly tracerProvider: TracerProvider;
  readonly meterProvider: MeterProvider;
  readonly loggerProvider: LoggerProvider;
  readonly instrumentationName: string;
  readonly instrumentationVersion: string;
  readonly captureContent: boolean;
  readonly logValidationFailures: boolean;
  readonly dimensionAllowlist: ReadonlySet<string> | undefined;
  readonly semconvRevision: SemconvRevision;
}

/** Validate and apply defaults to options. */
export function resolveOtelOptions(options: OtelExtensionOptions = {}): ResolvedOtelOptions {
  if (options.semconvRevision !== undefined && options.semconvRevision !== SEMCONV_REVISION) {
    throw new TypeError(`Unsupported semantic convention revision: ${options.semconvRevision}`);
  }
  return {
    tracerProvider: options.tracerProvider ?? trace.getTracerProvider(),
    meterProvider: options.meterProvider ?? metrics.getMeterProvider(),
    loggerProvider: options.loggerProvider ?? logs.getLoggerProvider(),
    instrumentationName: options.instrumentationName ?? DEFAULT_INSTRUMENTATION_NAME,
    instrumentationVersion: options.instrumentationVersion ?? OTEL_PACKAGE_VERSION,
    captureContent: options.captureContent ?? false,
    logValidationFailures: options.logValidationFailures ?? false,
    dimensionAllowlist:
      options.dimensionAllowlist !== undefined ? new Set(options.dimensionAllowlist) : undefined,
    semconvRevision: SEMCONV_REVISION,
  };
}
