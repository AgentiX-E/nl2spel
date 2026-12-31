# @agentix-e/nl2spel

> Natural Language → SpEL Core Engine
>
> Runtime dependency: `@agentix-e/spel-ts` ^2.1.0 · Four-layer hybrid architecture · 1278 tests · Chinese & English

[![npm](https://img.shields.io/badge/npm-1.6.1-blue.svg)](https://www.npmjs.com/package/@agentix-e/nl2spel)
[![API Docs](https://img.shields.io/badge/docs-TypeDoc-blue)](https://agentix-e.github.io/nl2spel/api/nl2spel/)
[![Coverage](https://img.shields.io/badge/coverage-report-blue)](https://agentix-e.github.io/nl2spel/coverage/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

---

## API Documentation

Full API documentation → [nl2spel API](https://agentix-e.github.io/nl2spel/api/nl2spel/)

## Core Modules

```typescript
import {
  NL2SpelEngine,        // Main engine
  PatternMatcher,       // Layer 0: Pattern matching (69 built-in patterns)
  IntentClassifier,     // Layer 1: Intent classification (15 NLIntent types)
  TemplateEngine,       // Layer 1: Template filling (15 template categories)
  PromptBuilder,        // Layer 2: LLM Prompt construction
  ValidationPipeline,   // Validation pipeline (5 stages: parse, type, semantic, context, final)
  AutoFixer,            // Auto-fixer (10 error types)
  SelfCorrectionLoop,   // Self-correction loop (max 3 iterations)
  StrategyRouter,       // Strategy router (Pattern → Template → LLM)
  ContextExtractor,     // Context extraction
  SchemaFormatter,      // Schema formatting
  ChineseNumberParser,  // Chinese number parsing
  ProviderRegistry,     // Provider registration management
  providerContractChecks, // Shared LLMProvider conformance suite
} from '@agentix-e/nl2spel';
```

`@agentix-e/spel-ts` is a runtime dependency: the validation pipeline uses its
tokenizer for structural checks and literal boundaries.

## Extensions

Lifecycle hooks, append-only prompt enrichment, LLM call middleware and a per-call telemetry context (`requestId`, span/log `attributes`, metric `dimensions`) are available without adding a dependency. All extensions are fail-open and cost nothing when unused; see the [Extensibility & telemetry guide](../../docs/extensions.md).

For drop-in OpenTelemetry traces, metrics and logs over these contracts, install
the optional [`@agentix-e/nl2spel-otel`](../nl2spel-otel/README.md) adapter and
pass `createOtelExtensions()` as `extensions`. The core package never depends on
OpenTelemetry; see the [Observability guide](../../docs/observability.md).

## Architecture

```
NL2SpelEngine
├── StrategyRouter          (Three-layer strategy routing)
│   ├── Layer 0: PatternMatcher    (69 built-in patterns, ≤ 1ms average SLO)
│   ├── Layer 1: TemplateEngine    (15 intents, 15 template categories)
│   └── Layer 2: LLMProvider       (Pluggable, via ProviderRegistry)
├── ValidationPipeline      (Parse → Type → Semantic → Context → Final)
├── AutoFixer               (=== → ==, && → and, unterminated literal, ...)
├── SelfCorrectionLoop       (Max 3 correction iterations)
├── ContextExtractor         (Auto-extract ContextSchema)
└── PromptBuilder            (Chinese/English System Prompt + EBNF + Few-Shot)
```

## Quick Start

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';

const engine = new NL2SpelEngine();

// Offline mode (no LLM dependency)
const result = await engine.generate('amount > 1000', { offlineOnly: true });
console.log(result.expression); // #amount > 1000
console.log(result.strategy);   // pattern
```

See the [User Guide](../../docs/user-guide.md) for the verified phrasing table,
compound-sentence rules, field naming and strict field policy.

## Performance

Measured by `packages/nl2spel/benchmark.mjs` in CI; the script fails when a
target is missed.

| Metric | SLO target |
|--------|-------|
| Pattern match average | ≤ 1ms |
| Intent classification average | ≤ 5ms |
| Template generation average | ≤ 10ms |
| Validation pipeline average | ≤ 5ms |

## Verification

- 1278 unit and corpus tests, ≥ 95% coverage (statements, branches, functions,
  lines) for the package and for every source file.
- Offline evaluation harness: `pnpm --filter @agentix-e/nl2spel run eval` checks
  93 corpus cases plus 24 perturbations against a committed baseline.
- `providerContractChecks` gives provider authors the same nine timeout, retry,
  streaming and credential-redaction checks the bundled providers pass.

Generated expressions are text, not a verdict on safety: see
[the security guide](../../docs/security.md) before evaluating one.

## License

Built on [@agentix-e/spel-ts](https://github.com/AgentiX-E/spel-ts) — TypeScript SpEL parser and evaluator.

## Ecosystem
- [@agentix-e/spel-ts](https://github.com/AgentiX-E/spel-ts) — SpEL parser and evaluator
- [@agentix-e/spel-editor](https://github.com/AgentiX-E/spel-editor) — Web-embeddable SpEL editor

MIT © 2025 Agentix-E
