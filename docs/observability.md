# Observability

`@agentix-e/nl2spel` exposes a dependency-free observation contract; an optional
adapter package, `@agentix-e/nl2spel-otel`, maps it to OpenTelemetry. The core
package never imports OpenTelemetry, so offline and browser builds keep their
zero-overhead path unless telemetry or extensions are configured.

## Two layers

1. **Core extension contract** — `ExtensionConfig.hooks`, `promptEnrichers`,
   `llmMiddleware` and per-call `telemetry` (`requestId`, `attributes`,
   `dimensions`). See [Extensions & telemetry](./extensions.md) for the complete
   lifecycle event and hook reference.
2. **OpenTelemetry adapter** — `createOtelExtensions(options?)` from
   `@agentix-e/nl2spel-otel` implements the hooks and LLM middleware with spans,
   metrics and structured logs. The host supplies its own SDK, exporters,
   samplers and resource.

You can also consume the core contract directly (custom metrics vendor, logging
pipeline or in-process collector) without adding OpenTelemetry.

## Quick start

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { createOtelExtensions } from '@agentix-e/nl2spel-otel';

const engine = new NL2SpelEngine({
  extensions: createOtelExtensions({
    // optional: explicit providers; omit to use the OTel global providers
    // tracerProvider, meterProvider, loggerProvider
    captureContent: false,
    logValidationFailures: false,
  }),
});

const result = await engine.generate('订单金额大于1000', {
  telemetry: {
    requestId: 'req-123',
    attributes: { tenant: 'acme' },             // spans + logs
    dimensions: { env: 'prod', region: 'eu' },  // metrics only
  },
});
```

If no OTel provider is registered, the OpenTelemetry API is a no-op and the
engine still runs normally. Configuration can also live at the engine level:

```typescript
const engine = new NL2SpelEngine({
  extensions: createOtelExtensions(),
  telemetry: { dimensions: { env: 'prod' } }, // defaults; per-call values override
});
```

## Host tags and metric dimensions

| Bag | Destination | Cardinality guidance |
|---|---|---|
| `attributes` | Spans and logs, merged over engine defaults and written after library attributes | High cardinality allowed (tenant id, user id, request id) |
| `dimensions` | Every metric data point, filtered by `dimensionAllowlist` | Keep low cardinality (environment, region, feature flag) |

- Per-call values override engine-level defaults; defaults do not merge into
  per-call values for the same key.
- Reserved namespaces `nl2spel.*`, `gen_ai.*`, `exception.*` and the exact key
  `error.type` are rejected with a diagnostic. Library attributes are written
  last and can never be overwritten.
- Keys must match `/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/`, values must be finite
  numbers, booleans or strings up to 128 characters. At most 32 attributes and
  16 dimensions are accepted per scope.
- Use `dimensionAllowlist: ['env', 'region']` to enforce which host dimensions
  reach metrics; spans and logs still receive all host attributes.

## What is recorded

### Traces

Root span `nl2spel.generate` with child spans in execution order:
`nl2spel.pattern`, `nl2spel.decomposition`, `nl2spel.template`,
`nl2spel.validation`, `nl2spel.prompt.enrich`, `nl2spel.self_correction` and
`chat <model>` (CLIENT) for each provider attempt. Provider calls execute inside
the client span's OpenTelemetry context, so instrumented HTTP clients nest
under the matching `chat` span.

### Metrics

- GenAI standard histograms: `gen_ai.client.operation.duration` (seconds) and
  `gen_ai.client.token.usage` (`{token}`, input/output via `gen_ai.token.type`),
  both using the recommended explicit bucket boundaries.
- `nl2spel.generations`, `nl2spel.generation.duration`,
  `nl2spel.validation.failures`, `nl2spel.validation.duration`,
  `nl2spel.self_correction.attempts`, `nl2spel.refusals`, `nl2spel.hook.errors`.

Full instrument attribute tables are in the
[package README](../packages/nl2spel-otel/README.md#metrics).

### Logs

`nl2spel.response.refused` (WARN), `nl2spel.llm.error` (ERROR),
`nl2spel.validation.failure` (WARN, opt-in with `logValidationFailures: true`)
and `nl2spel.hook.error` (WARN). Records are emitted inside the root span
context when one exists, so their trace id matches the generation span. The
request id links logs, spans, metric exemplars and host-side feedback records.

## Refusal codes

Failures carry machine-readable codes from the core engine
(`NL2SPEL_LOW_CONFIDENCE`, `NL2SPEL_NO_PROVIDER`, `NL2SPEL_ALL_PROVIDERS_FAILED`,
`NL2SPEL_OFFLINE_UNMATCHED`, `NL2SPEL_UNCONVERTIBLE_CLAUSE`). They populate
`nl2spel.refusal.code`, `error.type` and refusal logs; no message parsing is
required. Failures without a code fall back to the error name.

## Privacy and content capture

`captureContent` defaults to `false` in every component. By default no input
text, prompt, generated expression or model output reaches a span, metric or
log record. The adapter's privacy test asserts that a sentinel secret in the
input never appears in serialized telemetry.

Set `captureContent: true` only when your policy allows storing this content:

- root span: `nl2spel.input`, `nl2spel.expression`;
- `chat` span: `gen_ai.system_instructions`, `gen_ai.input.messages`,
  `gen_ai.output.messages` (JSON strings with `role` and `content`);
- refusal logs: `nl2spel.input`; validation failure logs: `nl2spel.expression`;
  LLM error logs: `gen_ai.input.messages`.

Never pass API keys, authorization headers or other secrets as host attributes
or dimensions; they are forwarded as provided and are not inspected or redacted.

## Semantic conventions

The mapping is isolated in `packages/nl2spel-otel/src/semconv.ts`, pinned to
`SEMCONV_REVISION = 'genai-2026-12-30'` and locked by inline snapshots. The
GenAI conventions are Development status; `nl2spel.*` names are the library's
stable contract. Upgrading the GenAI conventions is a reviewed change to the
single mapping module plus its snapshot fixtures. Passing an unsupported
`semconvRevision` option throws a `TypeError`.

## Failure isolation

Extension hooks, prompt enrichers and middleware are fail-open: a throwing hook
becomes a diagnostic (`nl2spel.hook.error` log plus `nl2spel.hook.errors`
counter); the provider is always called at most once with the original prompt
and options, and the provider's outcome always wins. Telemetry problems never
fail a generation.
