# @agentix-e/nl2spel-otel

> OpenTelemetry traces, metrics and logs for `@agentix-e/nl2spel`, built on the core extension contracts
>
> Optional adapter · metadata-only by default · explicit providers · pinned GenAI semantic conventions

[![npm](https://img.shields.io/badge/npm-1.6.1-blue.svg)](https://www.npmjs.com/package/@agentix-e/nl2spel-otel)
[![API Docs](https://img.shields.io/badge/docs-TypeDoc-blue)](https://agentix-e.github.io/nl2spel/api/nl2spel-otel/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

---

## What this package does

`@agentix-e/nl2spel-otel` implements the zero-dependency extension contracts of
`@agentix-e/nl2spel` with OpenTelemetry:

- lifecycle hooks map generation events to spans, metrics and log records;
- LLM middleware wraps provider calls in GenAI `chat <model>` client spans and
  propagates the span context to the provider call so instrumented HTTP clients
  nest underneath;
- diagnostics from extensions, prompt enrichers, middleware and host telemetry
  become `nl2spel.hook.errors` counter increments and `nl2spel.hook.error` logs.

The package depends only on `@opentelemetry/api` and `@opentelemetry/api-logs`.
It ships no SDK, exporter or sampler: the host configures its own OpenTelemetry
setup. When no provider is registered, the OpenTelemetry API is a no-op and the
extensions remain valid.

## Installation

```bash
npm install @agentix-e/nl2spel @agentix-e/nl2spel-otel
```

Your application also installs and configures its OpenTelemetry SDK and
exporters as usual.

## Quick start

Configure the OpenTelemetry SDK for your process, then pass the adapter
extension configuration to the engine:

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { createOtelExtensions } from '@agentix-e/nl2spel-otel';

const engine = new NL2SpelEngine({
  extensions: createOtelExtensions(),
});

const result = await engine.generate('订单金额大于1000', {
  telemetry: {
    requestId: 'req-123',                 // optional; generated when omitted
    attributes: { tenant: 'acme' },        // spans and logs (high cardinality allowed)
    dimensions: { env: 'prod', region: 'eu' }, // metrics only (keep low cardinality)
  },
});
```

Explicit providers can be passed instead of relying on the global providers:

```typescript
const extensions = createOtelExtensions({
  tracerProvider,
  meterProvider,
  loggerProvider,
  instrumentationName: '@agentix-e/nl2spel-otel',
  instrumentationVersion: '1.6.1',
});
```

## Options

`createOtelExtensions(options?)` accepts:

| Option | Default | Description |
|---|---|---|
| `tracerProvider` | global tracer provider | Tracer provider for spans. |
| `meterProvider` | global meter provider | Meter provider for metrics. |
| `loggerProvider` | global logger provider | Logger provider for log records. |
| `instrumentationName` | `@agentix-e/nl2spel-otel` | Instrumentation scope name for every signal. |
| `instrumentationVersion` | package version | Instrumentation scope version. |
| `captureContent` | `false` | Add inputs, prompts, expressions and model output to spans/logs. |
| `logValidationFailures` | `false` | Emit a WARN log record for each failed validation run. |
| `dimensionAllowlist` | none | Restrict host metric dimensions to these keys. |
| `semconvRevision` | `genai-2026-12-30` | Pinned semantic-convention revision; another value throws `TypeError`. |

## Signals

### Traces

All child spans use the root span context, so they nest under `nl2spel.generate`
regardless of when the lifecycle event is emitted.

| Span | Kind | Key attributes |
|---|---|---|
| `nl2spel.generate` | INTERNAL | `nl2spel.request_id`, `nl2spel.strategy`, `nl2spel.confidence`, `nl2spel.success`, `nl2spel.outcome`, `nl2spel.validation.enabled`, `nl2spel.self_correction.enabled`, `nl2spel.offline_only`, `nl2spel.failure.stage`, `nl2spel.refusal.code`, `error.type`, host attributes |
| `nl2spel.pattern` | INTERNAL | `nl2spel.layer.matched`, `nl2spel.layer.accepted`, `nl2spel.pattern.id`, `nl2spel.layer.confidence` |
| `nl2spel.decomposition` | INTERNAL | `nl2spel.decomposition.compound`, `nl2spel.decomposition.clauses`, `nl2spel.layer.accepted`, `nl2spel.layer.confidence` |
| `nl2spel.template` | INTERNAL | `nl2spel.layer.matched`, `nl2spel.layer.accepted`, `nl2spel.template.name`, `nl2spel.template.unfilled_slots`, `nl2spel.layer.confidence` |
| `nl2spel.validation` | INTERNAL | `nl2spel.validation.stage`, `nl2spel.validation.origin`, `nl2spel.validation.attempt`, `nl2spel.validation.valid`, `nl2spel.validation.error.count`, `nl2spel.validation.error.codes` |
| `nl2spel.self_correction` | INTERNAL | `nl2spel.self_correction.attempts`, `nl2spel.self_correction.corrected` |
| `nl2spel.prompt.enrich` | INTERNAL | `nl2spel.prompt.phase`, `nl2spel.prompt.attempt`, `nl2spel.prompt.enrichers`, `nl2spel.prompt.appended_chars`, `nl2spel.prompt.skipped` |
| `chat <model>` | CLIENT | `gen_ai.operation.name=chat`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.response.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, `gen_ai.response.finish_reasons`, `error.type` on failure |

When the request model is unknown the client span is named `chat`. A failed
provider call records a `gen_ai.client.operation.exception` span event with
`exception.type`, `exception.message` and `exception.stacktrace` (truncated to
4 KiB) and sets the span status to ERROR. The provider call runs inside the OTel
context of the client span, so auto-instrumented HTTP calls are its children.

`nl2spel.validation` spans use the validation duration from the event as their
duration. `nl2spel.validation.stage` is the first failing stage, or `all` when
the validation run passed.

### Metrics

Host `dimensions` are attached to every metric data point, filtered by
`dimensionAllowlist` when configured. Library-owned attributes are merged last
and can never be overwritten. Host `attributes` are never written to metrics.

| Instrument | Type | Unit | Attributes |
|---|---|---|---|
| `gen_ai.client.operation.duration` | Histogram, GenAI buckets | `s` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` when known, `error.type` on failure, host dimensions |
| `gen_ai.client.token.usage` | Histogram, GenAI buckets | `{token}` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model` when known, `gen_ai.token.type` (`input` / `output`), host dimensions |
| `nl2spel.generations` | Counter | `{generation}` | `nl2spel.strategy`, `nl2spel.outcome` (`completed` / `failed`), host dimensions |
| `nl2spel.generation.duration` | Histogram | `s` | `nl2spel.strategy`, `nl2spel.outcome`, host dimensions |
| `nl2spel.validation.failures` | Counter | `{failure}` | `nl2spel.validation.stage`, `nl2spel.validation.code`, `nl2spel.validation.origin`, host dimensions |
| `nl2spel.validation.duration` | Histogram | `s` | `nl2spel.validation.stage`, host dimensions |
| `nl2spel.self_correction.attempts` | Histogram | `{attempt}` | `nl2spel.strategy`, host dimensions |
| `nl2spel.refusals` | Counter | `{refusal}` | `nl2spel.refusal.code`, host dimensions |
| `nl2spel.hook.errors` | Counter | `{error}` | `nl2spel.hook.kind`, `nl2spel.hook.name`, host dimensions |

`promptTokens` and `completionTokens` map to the `input` and `output` token
types; `totalTokens` is not emitted separately because it can be derived.

### Logs

Logs are emitted inside the root span context when one exists, so records carry
the trace id of the generation span.

| Event name | Severity | When |
|---|---|---|
| `nl2spel.response.refused` | WARN | A generation fails or is refused (`NL2SPEL_*` refusal code, or the error name when no code exists). |
| `nl2spel.llm.error` | ERROR | A provider call fails. |
| `nl2spel.validation.failure` | WARN | A validation run fails; only when `logValidationFailures: true`. |
| `nl2spel.hook.error` | WARN | Any extension or telemetry diagnostic; carries `nl2spel.hook.kind` and `nl2spel.hook.name`. |

Log attributes include `nl2spel.request_id`, the relevant provider/model,
refusal/validation fields and host attributes. Telemetry diagnostics that occur
before a generation starts (for example a dropped reserved key in engine-level
telemetry defaults) have no trace context.

## Host attributes and dimensions

- **`attributes`** travel to spans and logs. They may be high-cardinality
  (request ids, tenant ids) and are best suited for filtering traces and logs.
- **`dimensions`** travel to metrics only and should be low-cardinality
  (environment, region, feature flag). Use `dimensionAllowlist` to enforce a
  subset of keys at the adapter boundary.
- Keys in the `nl2spel.*`, `gen_ai.*` and `exception.*` namespaces and the exact
  key `error.type` are reserved and dropped by the core telemetry sanitizer
  with a diagnostic.
- Library attributes are written after host values and cannot be overwritten.

## Privacy

`captureContent` is `false` by default. In that mode no input text, prompt,
generated expression or model output is written to any span, metric or log
record; hook diagnostics carry only the hook kind, hook name and request id.
Enabling `captureContent: true` is an explicit opt-in that adds:

- `nl2spel.input` and `nl2spel.expression` to the root span;
- `gen_ai.system_instructions`, `gen_ai.input.messages` and
  `gen_ai.output.messages` to `chat` spans and LLM error logs;
- `nl2spel.expression` to opt-in validation failure logs and `nl2spel.input` to
  refusal logs.

Never put API keys, authorization headers or other secrets in `attributes` or
`dimensions`; the adapter does not inspect or redact host-provided values.

## Semantic conventions

All emitted attribute, metric, event and bucket names live in `src/semconv.ts`.
`SEMCONV_REVISION` is pinned to `genai-2026-12-30` and every value is asserted by
inline snapshots. The GenAI conventions are still in Development status; the
mapping is isolated in one module so upgrading is a reviewable change to that
file and its snapshot fixtures.

## Error codes

The core engine attaches stable codes to refusals and provider errors
(`NL2SPEL_LOW_CONFIDENCE`, `NL2SPEL_NO_PROVIDER`, `NL2SPEL_ALL_PROVIDERS_FAILED`,
`NL2SPEL_OFFLINE_UNMATCHED`, `NL2SPEL_UNCONVERTIBLE_CLAUSE`). The adapter uses
them for `nl2spel.refusal.code`, `error.type` and the refusal log, so dashboards
do not need to parse error messages.

## Verification

- 28 tests using the real OpenTelemetry SDK in-memory exporters for spans,
  metrics and logs; no mocks of the OTel API.
- 100% coverage of statements, branches, functions and lines.
- Privacy test asserts that a sentinel secret in the input never reaches any
  serialized span, log or metric when `captureContent` is `false`.
- Snapshot tests lock the semantic-convention table and GenAI bucket boundaries.

## Related

- [Extensions & telemetry contract](../../docs/extensions.md)
- [Observability guide](../../docs/observability.md)
- [Architecture](../../docs/architecture.md)
- [Security guide](../../docs/security.md)
