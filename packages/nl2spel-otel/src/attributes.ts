import type { Attributes, HrTime } from '@opentelemetry/api';
import { isReservedTelemetryKey } from '@agentix-e/nl2spel';
import type { TelemetryValue } from '@agentix-e/nl2spel';

/** A validated host telemetry bag (attributes or dimensions). */
export type TelemetryBag = Readonly<Record<string, TelemetryValue>>;

/**
 * Copy host attributes for spans and logs. Reserved keys are dropped even
 * though the core contract already filters them; this keeps direct adapter
 * use safe as well.
 */
export function hostAttributes(bag: TelemetryBag): Record<string, TelemetryValue> {
  const attributes: Record<string, TelemetryValue> = {};
  for (const [key, value] of Object.entries(bag)) {
    if (isReservedTelemetryKey(key)) continue;
    attributes[key] = value;
  }
  return attributes;
}

/**
 * Copy host metric dimensions, applying the optional allowlist and dropping
 * reserved keys. Library-owned attributes are merged after this call.
 */
export function dimensionAttributes(
  bag: TelemetryBag,
  allowlist: ReadonlySet<string> | undefined,
): Attributes {
  const attributes: Attributes = {};
  for (const [key, value] of Object.entries(bag)) {
    if (isReservedTelemetryKey(key)) continue;
    if (allowlist !== undefined && !allowlist.has(key)) continue;
    attributes[key] = value;
  }
  return attributes;
}

/** Convert Unix epoch milliseconds to an OTel `HrTime` tuple. */
export function toHrTime(epochMs: number): HrTime {
  const seconds = Math.floor(epochMs / 1000);
  const nanos = Math.round((epochMs - seconds * 1000) * 1e6);
  return [seconds, nanos];
}
