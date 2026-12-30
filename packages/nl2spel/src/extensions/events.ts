import type { GenerationEventBase } from './types.js';

/** Start a lifecycle event: same schema version, request id and clock for all. */
export function eventBase(requestId: string): GenerationEventBase {
  return { schemaVersion: 1, requestId, timestamp: Date.now() };
}

/** Serialise an error for a lifecycle event without leaking non-string values. */
export function serializeError(error: unknown): {
  readonly name: string;
  readonly code?: string;
  readonly message: string;
} {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      name: error.name || 'Error',
      message: error.message,
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}
