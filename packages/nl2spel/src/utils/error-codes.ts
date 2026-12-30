/** Stable machine-readable error codes attached to generation failures. */
export const NL2SPEL_ERROR_CODES = {
  /** A result was rejected by the caller's `minConfidence` floor. */
  LOW_CONFIDENCE: 'NL2SPEL_LOW_CONFIDENCE',
  /** No LLM provider was registered or forced for an LLM-required input. */
  NO_PROVIDER: 'NL2SPEL_NO_PROVIDER',
  /** Every registered provider failed. */
  ALL_PROVIDERS_FAILED: 'NL2SPEL_ALL_PROVIDERS_FAILED',
  /** Offline mode had no pattern or template for the input. */
  OFFLINE_UNMATCHED: 'NL2SPEL_OFFLINE_UNMATCHED',
  /** A compound sentence contained a clause no pattern could convert. */
  UNCONVERTIBLE_CLAUSE: 'NL2SPEL_UNCONVERTIBLE_CLAUSE',
} as const;

export type NL2SpelErrorCode = (typeof NL2SPEL_ERROR_CODES)[keyof typeof NL2SPEL_ERROR_CODES];

/** Create a plain Error carrying a stable `code` property. */
export function codedError(code: NL2SpelErrorCode, message: string): Error {
  const error = new Error(message) as Error & { code: NL2SpelErrorCode };
  error.code = code;
  return error;
}
