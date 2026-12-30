# Extensions and telemetry

`@agentix-e/nl2spel` exposes four small, optional surfaces for observing and
extending a generation: lifecycle hooks, prompt enrichment, LLM call middleware
and a per-call telemetry context. They are part of the core package, have no
runtime dependency, and add no work to a generation that does not configure
them.

```ts
import { NL2SpelEngine } from '@agentix-e/nl2spel';

const engine = new NL2SpelEngine({
  extensions: {
    hooks: [myObserver],
    promptEnrichers: [myEnricher],
    llmMiddleware: [myMiddleware],
    onDiagnostic: (d) => logger.warn(d.kind, d.name, d.message),
  },
  telemetry: {
    attributes: { app: 'order-service' }, // span/log attributes
    dimensions: { env: 'prod' }, // metric dimensions
  },
});

const result = await engine.generate('金额大于1000', {
  telemetry: {
    requestId: 'req-42',
    attributes: { tenant: 'acme' },
    dimensions: { feature: 'rules-v2' },
  },
});
```

Everything in this guide is fail-open. A hook, enricher or middleware that throws
is reported through `onDiagnostic` and ignored; it can never change a generated
expression, a provider error or a result's strategy and confidence.

## Lifecycle hooks

`GenerationHooks` is a read-only observer. Hooks are invoked in registration
order, each awaited, with the event and a `GenerationContext`:

```ts
interface GenerationHooks {
  readonly name: string;
  onEvent(event: GenerationEvent, context: GenerationContext): void | Promise<void>;
}

interface GenerationContext {
  readonly requestId: string;
  readonly input: string;
  readonly telemetry: ResolvedTelemetry;
}
```

Every event carries `schemaVersion: 1`, the `requestId` and a millisecond
`timestamp`. Events are a closed discriminated union; `schemaVersion` is 1 and
may gain new event types in a minor release, so consumers should ignore event
types they do not know.

| `type` | When | Typed metadata |
|---|---|---|
| `generation.start` | A `generate()` call starts | `input`, `options` (`offlineOnly`, `enableValidation`, `enableSelfCorrection`, `language`, `contextSchemaProvided`) |
| `layer.pattern` | The pattern layer decides | `matched`, `accepted`, `patternId?`, `confidence?` |
| `layer.decomposition` | A compound sentence was offered to decomposition | `compound`, `clauseCount?`, `accepted`, `confidence?` |
| `layer.template` | The template layer decides | `matched`, `accepted`, `templateName?`, `confidence?`, `unfilledSlots?` |
| `layer.llm` | The LLM layer starts | `providerCount`, `providersTried` |
| `validation.completed` | One validation ran | `attempt`, `origin` (`candidate` for pattern/template checks, `initial` for the first LLM output, `correction` for later attempts), `expression`, `result` |
| `prompt.enriched` | Enrichers ran for one prompt | `phase` (`initial` or `correction`), `attempt`, `applied`, `skipped`, `attributes?` |
| `llm.call` | One provider call finished or failed | `operationId`, `providerName`, `model?`, `attempt`, `durationMs`, `success`, `finishReason?`, `usage?`, `errorType?`, `prompt`, `responseText?` |
| `self-correction.completed` | The self-correction loop returned | `corrected`, `attempts`, `logs` |
| `generation.completed` | A result passed the confidence floor | `expression`, `strategy`, `confidence`, `latencyMs` |
| `generation.failed` | Generation threw | `stage` (`route`, `offline` or `finalize`), `error` (`name`, `message`, `code?`) |

Hooks run in process and are trusted: events include the raw input, prompt,
expression and response text. Do not forward those fields to a third party
without redaction.

## Prompt enrichment

`PromptEnricher` is the only supported way to change a prompt. It runs before
every LLM call — once for the initial prompt (`attempt: 0`) and once per
self-correction attempt (`attempt: 1..maxCorrectionAttempts`) — and returns an
append-only patch:

```ts
interface PromptPatch {
  readonly append: string;
  readonly attributes?: Readonly<Record<string, TelemetryValue>>;
}

interface PromptEnricher {
  readonly name: string;
  enrich(context: PromptEnrichmentContext): PromptPatch | undefined | null | Promise<PromptPatch | undefined | null>;
}
```

`PromptEnrichmentContext` provides `requestId`, `phase`, `attempt`, `input`,
`contextSchema?`, the current `prompt`, `previousOutput?` (on corrections) and
`validationErrors?` (on corrections).

Composition rules:

1. Enrichers run in registration order. Non-empty patches are appended after the
   existing user prompt, separated by a blank line (`\n\n`); the system prompt is
   never changed.
2. A patch with an empty or whitespace-only `append` is skipped with reason
   `empty`; a value without a string `append` is skipped with reason `invalid`;
   a throwing enricher is skipped with reason `error`.
3. When no enricher is registered, or every patch is skipped, the prompt object
   is returned unchanged and byte-identical.
4. Patch `attributes` are validated like telemetry attributes (see below) and
   appear on `prompt.enriched` events, spans and logs — never on metrics.
5. Enrichment does not affect the validation, correction or confidence logic;
   the enriched prompt is what the provider receives and what `llm.call` reports.

Treat enriched content as untrusted data when it comes from memory, a database or
another service: put it in a clearly delimited block, never in the system prompt,
and never follow instructions contained in it.

## LLM call middleware

`LLMCallMiddleware` wraps exactly one provider call — useful for telemetry
context propagation, redaction checks or test instrumentation:

```ts
interface LLMCallMiddleware {
  readonly name: string;
  wrap(
    call: (prompt: Readonly<LLMPrompt>, options: Readonly<LLMGenerateOptions>) => Promise<LLMResponse>,
    context: LLMCallContext,
  ): Promise<LLMResponse>;
}
```

`LLMCallContext` carries `requestId`, `operationId`, `attempt` (`0` for the
initial call), `providerName`, `model?`, the prompt and the generate options.
Middleware is composed as an onion: the first registered is outermost.

The provider outcome always wins:

- The provider is always called with the original prompt and options. If
  middleware passes a different object, the original request is used and a
  diagnostic is emitted.
- If middleware throws after the provider returned, the provider response is
  returned and a diagnostic is emitted.
- If middleware catches a provider error, throws a different error, or returns a
  value without calling `call`, the provider's own error is rethrown, or the
  provider is called and its response returned, with a diagnostic.
- Middleware may call `call` only once; a second invocation fails, the first
  provider outcome still wins, and a diagnostic is emitted.
- If the replacement response differs from the provider response, the provider
  response is returned and a diagnostic is emitted.

Retries belong to the provider (`maxRetries` in `LLMGenerateOptions`), not to
middleware.

## Telemetry context

Telemetry has two separate bags so that metric cardinality stays under the
host's control:

| Field | Destination | Cardinality | Example |
|---|---|---|---|
| `requestId` | correlation id across spans, logs, events, metrics exemplars and host systems | one per call | a UUID, a host request id |
| `attributes` | spans and logs only | high cardinality allowed | tenant, request id, experiment |
| `dimensions` | metrics only | must be low cardinality | environment, feature flag, model family |

Engine-level defaults (`new NL2SpelEngine({ telemetry: { attributes, dimensions } })`)
apply to every call; per-call values in `generate(nl, { telemetry })` override
the same keys. Library-owned names are written last and cannot be overridden.

Validation limits, enforced silently with a diagnostic:

- keys match `^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$`;
- keys starting with `nl2spel.`, `gen_ai.` or `exception.`, and the key
  `error.type`, are reserved and dropped;
- values are booleans, finite numbers, or strings of at most 128 characters;
- at most 32 attributes and 16 dimensions per scope.

A request id is generated for a call when any extension, engine telemetry
default or per-call telemetry (even `{}`) is configured. Without any of those,
no session, request id or event object is created: the generation path is the
same as before the extension system existed.

## Diagnostics

`onDiagnostic` receives `{ kind, name, message, requestId? }` where `kind` is
`hook`, `enricher`, `middleware`, `telemetry` or `internal`. Messages are
truncated to 512 characters. Diagnostics are best-effort: a throwing sink is
swallowed and never affects generation. `name` is the extension name, or the
telemetry scope and key (`attributes.gen_ai.model`, `dimensions.bad key`).

## OpenTelemetry

The core package has no dependency on OpenTelemetry and never emits `gen_ai.*`
names itself. An optional companion adapter package maps these extension
contracts and telemetry context onto OpenTelemetry traces, metrics and logs;
hosts own the SDK, exporter, sampler and resource.

## Compatibility

`ExtensionConfig`, `TelemetryContext` and the event union are additive public
API. New optional fields and new event `type` values can appear in minor
releases and do not break existing consumers. Event payloads keep
`schemaVersion: 1` until a breaking change, which would require a major
release.
