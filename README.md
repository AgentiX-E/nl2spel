# NL2SpEL

> Natural Language → Spring Expression Language (SpEL) Generation Engine
>
> Four-layer hybrid architecture (Pattern Matching + Semantic Templates + LLM API + WebLLM Local), supporting Chinese & English

[![CI](https://github.com/AgentiX-E/nl2spel/actions/workflows/ci.yml/badge.svg)](https://github.com/AgentiX-E/nl2spel/actions/workflows/ci.yml)
[![Docs](https://img.shields.io/badge/docs-TypeDoc-blue)](https://agentix-e.github.io/nl2spel/api/nl2spel/)
[![Benchmark](https://img.shields.io/badge/benchmark-latest-blue)](https://agentix-e.github.io/nl2spel/benchmark/)
[![Coverage](https://img.shields.io/badge/coverage-report-blue)](https://agentix-e.github.io/nl2spel/coverage/)
[![npm](https://img.shields.io/badge/npm-not%20published%20yet-lightgrey)](#package-structure)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-green)](https://nodejs.org/)

## What is NL2SpEL?

**NL2SpEL** converts natural-language input (Chinese or English) into Spring Expression Language (SpEL) expressions. It uses a **four-layer hybrid engine** that cascades through:

1. **Layer 0 — Pattern matching**: 69 bilingual patterns, average match latency bounded by the ≤ 1 ms benchmark SLO.
2. **Layer 1 — Semantic templates**: 15 intent types, offline, used when no pattern matches.
3. **Layer 2 — LLM API**: 7 preset OpenAI-compatible providers plus custom endpoints.
4. **Layer 3 — WebLLM**: optional browser-local inference via `@mlc-ai/web-llm`.

The engine returns the first layer that produces a validated expression. It never emits a partial rule for a compound sentence: if a clause cannot be converted, the request fails with `UnconvertibleClauseError` naming the clause.

### When should I use it?

- You're building a **no-code / low-code** platform that needs expression generation from user text
- You want to **bridge natural language and SpEL** in a rules engine, workflow builder, or chatbot
- You need **offline-first** expression generation (Layers 0–1 require zero network calls)
- You want **multi-LLM flexibility** — swap between DeepSeek, OpenAI, GLM, Copilot, or run fully local in the browser

---

## Architecture Overview

```
                    ┌─────────────────────────────────┐
                    │        NL2SpelEngine            │
                    │  generate({ offlineOnly, ... }) │
                    │  generateBatch / explain        │
                    └───────────────┬─────────────────┘
                                    │
                    ┌───────────────▼─────────────────┐
                    │       StrategyRouter            │
                    │  Pattern → Template → LLM       │
                    └───────┬───────┬───────┬─────────┘
                            │       │       │
              ┌─────────────▼─┐  ┌──▼───┐  ┌▼──────────┐
              │  Layer 0      │  │Layer1│  │  Layer 2  │
              │  Pattern Match │  │ Templ│  │  LLM API  │
              │  (69 patterns) │  │ (15  │  │  (7 preset│
              │                │  │intents│ │  + custom)│
              └────────────────┘  └──────┘  └───────────┘
                                                    │
                                          ┌─────────▼─────────┐
                                          │  Layer 3 (optional)│
                                          │  WebLLM provider   │
                                          │  + GBNF generator  │
                                          │  Browser-only      │
                                          └────────────────────┘
```

GBNF grammars are generated for engines that accept llama.cpp grammar constraints; `@mlc-ai/web-llm` does not currently expose a grammar parameter, so the provider does not auto-inject them.

## Package Structure

| Package | Description | Tests | Runtime dependencies |
|---|---|---|---|
| [`@agentix-e/nl2spel`](./packages/nl2spel/README.md) | Core engine | 1278 | `@agentix-e/spel-ts` ^2.0.2 |
| [`@agentix-e/nl2spel-openai`](./packages/nl2spel-openai/README.md) | LLM API provider | 80 (+17 optional live integration tests) | peer `@agentix-e/nl2spel` |
| [`@agentix-e/nl2spel-webllm`](./packages/nl2spel-webllm/README.md) | Browser-local LLM provider | 92 | peer `@agentix-e/nl2spel`, `@mlc-ai/web-llm` |
| [`@agentix-e/nl2spel-otel`](./packages/nl2spel-otel/README.md) | OpenTelemetry traces, metrics and logs (optional) | 28 | `@opentelemetry/api`, `@opentelemetry/api-logs`; peer `@agentix-e/nl2spel` |

All test counts are the numbers reported by `pnpm -r run test` on the current tree. All four packages are published to npm and share one version.

- [API Documentation](https://agentix-e.github.io/nl2spel/api/nl2spel/)
- [Coverage Report](https://agentix-e.github.io/nl2spel/coverage/)
- [Performance Benchmark](https://agentix-e.github.io/nl2spel/benchmark/)
- [User Guide](./docs/user-guide.md) · [Architecture](./docs/architecture.md) · [Extensions & telemetry](./docs/extensions.md) · [Observability](./docs/observability.md) · [Security guide](./docs/security.md)

## Quick Start

### Installation

All four packages share one version and are released together:

```bash
npm install @agentix-e/nl2spel         # core engine
npm install @agentix-e/nl2spel-openai  # optional: OpenAI-compatible LLM provider
npm install @agentix-e/nl2spel-webllm  # optional: browser-local WebLLM provider
npm install @agentix-e/nl2spel-otel    # optional: OpenTelemetry traces, metrics and logs
```

### Basic Usage

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';

const engine = new NL2SpelEngine();

// Layer 0 pattern matching (offline, no API key)
const r1 = await engine.generate('amount > 1000', { offlineOnly: true });
// { expression: '#amount > 1000', strategy: 'pattern', confidence: 0.98 }

const r2 = await engine.generate('年龄在18到60之间', { offlineOnly: true });
// { expression: '#age between {18, 60}', strategy: 'pattern', confidence: 0.95 }

// Compound rules are decomposed clause by clause
const r3 = await engine.generate('amount > 100 and amount < 5000', { offlineOnly: true });
// { expression: '(#amount > 100) and (#amount < 5000)', strategy: 'pattern', confidence: 0.98 }
```

Every phrasing documented in [the user guide](./docs/user-guide.md#verified-phrasings) is asserted end to end by `nl-to-spel-corpus.test.ts`.

### LLM Provider

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { OpenAICompatibleProvider } from '@agentix-e/nl2spel-openai';

const engine = new NL2SpelEngine();
engine.registerProvider(
  new OpenAICompatibleProvider({
    provider: 'deepseek',
    apiKey: process.env.DEEPSEEK_API_KEY!, // keep keys in the environment, never in source
  })
);

const result = await engine.generate('一个需要理解的复杂规则');
```

### Batch Generation

```typescript
const results = await engine.generateBatch(
  ['订单金额大于1000', '用户是VIP', '备注为空'],
  { offlineOnly: true }
);
```

### Debug / Explain

```typescript
const explanation = await engine.explain('amount > 1000');
console.log(explanation.intent);   // { primary: 'COMPARISON', complexity: 20.6, all: [...] }
console.log(explanation.strategy); // 'pattern'
console.log(explanation.patternId); // 'EN-CMP-GT'

// Per-call debug details are returned only when requested
const { debugInfo } = await engine.generate('amount > 1000', { debug: true });
```

### Generation Options

| Option | Default | Effect |
|---|---|---|
| `offlineOnly` | `false` | Stop after Pattern + Template layers; never touch the network |
| `preferredProvider` | — | Try the named provider before the registry order |
| `minConfidence` | `0.5` | Reject results below this confidence |
| `enableValidation` | `true` | Run the validation gates on each layer's result |
| `enableSelfCorrection` | router config (`true`) | Run the LLM self-correction loop when a schema is supplied |
| `language` | auto | `'zh'` or `'en'` prompt variant |
| `debug` | `false` | Attach `debugInfo` to the result |
| `contextSchema` / `context` | — | Supply schema directly or extract it from a plain object |
| `telemetry` | — | Per-call `requestId`, span/log `attributes` and metric `dimensions` (see [Extensions & telemetry](./docs/extensions.md)) |

## Performance SLO

`packages/nl2spel/benchmark.mjs` runs in CI and exits non-zero when any target is
missed:

| Metric | SLO target |
|---|---|
| Pattern match average | ≤ 1 ms |
| Intent classification average | ≤ 5 ms |
| Template generation average | ≤ 10 ms |
| Validation pipeline average | ≤ 5 ms |

[View the latest benchmark results →](https://agentix-e.github.io/nl2spel/benchmark/)

## Verification

| Gate | Current status |
|---|---|
| `@agentix-e/nl2spel` tests | 1278 passing |
| `@agentix-e/nl2spel-webllm` tests | 92 passing |
| `@agentix-e/nl2spel-openai` tests | 80 passing, 17 optional live-API tests skipped without `DEEPSEEK_API_KEY` (the CI runner injects it, so all 97 run there) |
| `@agentix-e/nl2spel-otel` tests | 28 passing, 100% coverage on all four dimensions using the real OpenTelemetry SDK in-memory exporters |
| Coverage thresholds (statements / branches / functions / lines) | ≥ 95% in every package, every source file and every dimension |
| Provider conformance | Both provider packages pass the same 9-check `providerContractChecks` suite (availability, response shape, retry, retry limit, credential redaction, timeout, streaming, stream errors) |
| Offline evaluation harness | 93 corpus cases + 24 perturbation cases, 100% exact/semantic/refusal/selective accuracy, no regressions against the committed baseline |
| Dependency audit | `pnpm audit` reports no known vulnerabilities |

Coverage and test counts are enforced by `pnpm -r run test --coverage` and reproduced by the CI workflow. There is no published third-party accuracy benchmark for this project; routing quality is verified with the contract tests, the end-to-end corpus and the offline evaluation harness.

### Offline Evaluation Harness

`packages/nl2spel/eval/` contains a versioned fixture corpus (93 cases across 12
categories), 24 controlled perturbations (whitespace, punctuation, synonyms, word
order, mixed language, particles) and a committed metric baseline. The runner
evaluates every case against the real offline engine, checks semantic equivalence
with `@agentix-e/spel-ts` when fixtures are supplied, and fails when any metric in
the baseline regresses:

```bash
pnpm --filter @agentix-e/nl2spel run eval          # gate against eval/baseline.json
pnpm --filter @agentix-e/nl2spel run eval:update   # rewrite the baseline after review
```

CI runs `run eval` on every push, so a rule regression cannot land silently.

### Provider conformance

`providerContractChecks(harness)` is exported from `@agentix-e/nl2spel` so every
`LLMProvider` — the two bundled ones and any provider you add — can be held to the
same behaviour:

- availability resolves to a boolean and is false when no credential is configured;
- `generate` returns trimmed text, the provider's own name and non-negative usage
  and latency numbers;
- transient failures are retried up to `maxRetries`, permanent ones stop
  immediately, and the timeout rejects promptly with an explanatory message;
- a configured API key never appears in an error message, even when the backend
  echoes it;
- `generateStream` yields cumulative `accumulated` text and a single final `done`
  chunk, and a failed stream rejects without leaking credentials.

The OpenAI-compatible package runs the suite against a local HTTP fixture (real
sockets, SSE framing and aborts), and the WebLLM package runs it against an engine
stub while keeping its timeout/retry loop and GBNF grammar generation real. CI also
injects `DEEPSEEK_API_KEY` into the OpenAI integration suite (17 live tests).

## Security: evaluating generated expressions

NL2SpEL generates expression text; it never evaluates it. A generated expression
is untrusted input until you validate it and evaluate it inside a restricted
context. The [security guide](./docs/security.md) covers the boundary, the
`SimpleEvaluationContext` configuration Spring recommends, size limits, AST
allowlisting, avoiding template concatenation, and the Spring advisories that
touch SpEL evaluation by CVE identifier.

## FAQ

### What SpEL features can NL2SpEL generate?
NL2SpEL generates expressions covering comparisons, logical operators, null checks, ranges, strings, collections, selection/projection, method invocation, permissions and type references. Simple patterns (69 bilingual) are matched offline; compound sentences are decomposed clause by clause; remaining sentences go to the template layer and then to the LLM layer (or are refused in offline mode).

### Do I need an API key?
No — for Layers 0–1 (pattern matching and semantic templates). API keys are only needed for Layer 2 (LLM API providers like DeepSeek, OpenAI) and Layer 3 (WebLLM runs locally with WebGPU). Keys are read from the environment; they are never part of this repository.

### Can I run it entirely offline in the browser?
Yes. Combine `@agentix-e/nl2spel` (offline patterns + templates) with `@agentix-e/nl2spel-webllm` (local Gemma/Phi models via WebGPU) for a fully offline, no-data-leaves-browser experience.

### How accurate is it?
There is no independent accuracy benchmark to quote. Correctness is guarded by two complementary suites: `builtin-patterns.contract.test.ts` asserts each pattern reproduces its declared examples in isolation, and `nl-to-spel-corpus.test.ts` asserts the expression callers actually receive end to end, including compound sentences and refusals.

## Versioning

`@agentix-e/nl2spel`, `@agentix-e/nl2spel-openai`, `@agentix-e/nl2spel-webllm`
and `@agentix-e/nl2spel-otel` share one version and are released together from a
single `v*` tag. The provider packages and the OpenTelemetry adapter declare
`@agentix-e/nl2spel` as a peer dependency at `>=<same version>`, so every
optional package always matches the core API it was tested against.

## Development

```bash
pnpm install
pnpm build
pnpm test
pnpm lint
pnpm format:check
pnpm --filter @agentix-e/nl2spel run eval
```

## License

Built on [@agentix-e/spel-ts](https://github.com/AgentiX-E/spel-ts) — TypeScript SpEL parser and evaluator.

## Ecosystem
- [@agentix-e/spel-ts](https://github.com/AgentiX-E/spel-ts) — SpEL parser and evaluator
- [@agentix-e/spel-editor](https://github.com/AgentiX-E/spel-editor) — Web-embeddable SpEL editor

MIT © 2025 Agentix-E
