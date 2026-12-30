import type {
  ResolvedTelemetry,
  TelemetryConfig,
  TelemetryContext,
  TelemetryValue,
} from './types.js';

/** Maximum accepted host attributes per scope. */
export const MAX_TELEMETRY_ATTRIBUTES = 32;

/** Maximum accepted host metric dimensions per scope. */
export const MAX_TELEMETRY_DIMENSIONS = 16;

/** Maximum accepted string value length. */
export const MAX_TELEMETRY_STRING_LENGTH = 128;

/** Maximum accepted key length. */
export const MAX_TELEMETRY_KEY_LENGTH = 64;

const KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const RESERVED_EXACT_KEYS: ReadonlySet<string> = new Set(['error.type']);
const RESERVED_PREFIXES: readonly string[] = ['nl2spel.', 'gen_ai.', 'exception.'];

export type TelemetryScope = 'attributes' | 'dimensions';

export type TelemetryIssueReason = 'key' | 'reserved' | 'value' | 'limit';

export interface TelemetrySanitizeIssue {
  readonly scope: TelemetryScope;
  readonly key: string;
  readonly reason: TelemetryIssueReason;
}

export interface TelemetrySanitizeResult {
  readonly entries: Record<string, TelemetryValue>;
  readonly issues: TelemetrySanitizeIssue[];
}

/**
 * Whether a key is owned by the library or by the OpenTelemetry conventions.
 * Host telemetry may never overwrite them.
 */
export function isReservedTelemetryKey(key: string): boolean {
  if (RESERVED_EXACT_KEYS.has(key)) return true;
  return RESERVED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/**
 * Whether a value is a bounded telemetry scalar: a finite number, a boolean,
 * or a string of at most {@link MAX_TELEMETRY_STRING_LENGTH} characters.
 */
export function isTelemetryValue(value: unknown): value is TelemetryValue {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.length <= MAX_TELEMETRY_STRING_LENGTH;
  return false;
}

/**
 * Filter a host attribute or dimension bag, returning only valid entries and
 * describing every dropped entry. Never throws.
 */
export function sanitizeTelemetry(
  input: Readonly<Record<string, unknown>> | undefined,
  scope: TelemetryScope,
  limit: number,
): TelemetrySanitizeResult {
  const entries: Record<string, TelemetryValue> = {};
  const issues: TelemetrySanitizeIssue[] = [];
  if (!input) return { entries, issues };

  let accepted = 0;
  for (const [key, value] of Object.entries(input)) {
    if (!KEY_PATTERN.test(key) || key.length > MAX_TELEMETRY_KEY_LENGTH) {
      issues.push({ scope, key, reason: 'key' });
      continue;
    }
    if (isReservedTelemetryKey(key)) {
      issues.push({ scope, key, reason: 'reserved' });
      continue;
    }
    if (!isTelemetryValue(value)) {
      issues.push({ scope, key, reason: 'value' });
      continue;
    }
    if (accepted >= limit) {
      issues.push({ scope, key, reason: 'limit' });
      continue;
    }
    entries[key] = value;
    accepted += 1;
  }
  return { entries, issues };
}

/**
 * Merge engine defaults with per-call telemetry, sanitise both scopes and pick
 * the request id (per-call, otherwise the supplied fallback).
 */
export function resolveTelemetry(
  defaults: TelemetryConfig | undefined,
  call: TelemetryContext | undefined,
  fallbackRequestId: string,
): ResolvedTelemetry & { readonly issues: readonly TelemetrySanitizeIssue[] } {
  const mergedAttributes: Record<string, unknown> = {
    ...(defaults?.attributes ?? {}),
    ...(call?.attributes ?? {}),
  };
  const mergedDimensions: Record<string, unknown> = {
    ...(defaults?.dimensions ?? {}),
    ...(call?.dimensions ?? {}),
  };
  const attributes = sanitizeTelemetry(mergedAttributes, 'attributes', MAX_TELEMETRY_ATTRIBUTES);
  const dimensions = sanitizeTelemetry(mergedDimensions, 'dimensions', MAX_TELEMETRY_DIMENSIONS);
  const requestedId = call?.requestId;
  const requestId =
    typeof requestedId === 'string' && requestedId.length > 0 ? requestedId : fallbackRequestId;
  return {
    requestId,
    attributes: attributes.entries,
    dimensions: dimensions.entries,
    issues: [...attributes.issues, ...dimensions.issues],
  };
}

/**
 * Generate a correlation id. Uses `crypto.randomUUID` when available and falls
 * back to a time-and-random id in runtimes without it.
 */
export function generateRequestId(): string {
  const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObject && typeof cryptoObject.randomUUID === 'function') {
    return cryptoObject.randomUUID();
  }
  return `nl2spel-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}
