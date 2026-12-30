export { createOtelExtensions, OtelAdapter } from './adapter.js';
export { DEFAULT_INSTRUMENTATION_NAME, resolveOtelOptions } from './options.js';
export type { OtelExtensionOptions, ResolvedOtelOptions } from './options.js';
export {
  SEMCONV,
  SEMCONV_REVISION,
  GEN_AI_DURATION_BUCKETS,
  GEN_AI_TOKEN_BUCKETS,
} from './semconv.js';
export type { Semconv, SemconvRevision } from './semconv.js';
export { OTEL_PACKAGE_VERSION } from './version.js';
