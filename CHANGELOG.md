# Changelog

All notable changes to the NL2SpEL project.

## [Unreleased]

## [1.6.1] — 2026-12-31

### Changed

- **`@agentix-e/spel-ts` requirement tightened to `^2.1.0`.** The engine uses no 2.1.0-only
  API (the tokenizer, parser and evaluator calls it makes are unchanged), but the declared
  range now matches the version the lockfile resolves and CI tests instead of accepting
  2.0.2. Verified on 2.1.0: format check, typecheck across all four packages, 1,278 core tests
  at 99.85/98.62/100/99.88 coverage, 92 webllm + 28 otel + 80 openai tests and the offline
  evaluation gate (93 corpus + 24 perturbation cases, no regressions).
- **All four packages move to 1.6.1 in lockstep.** The provider packages and the
  OpenTelemetry adapter require `@agentix-e/nl2spel` `>=1.6.1`; the instrumentation version
  constant, README badges and the root dependency table follow, and the metadata test keeps
  the four versions and peer ranges aligned.

## [1.6.0] — 2026-12-31

### Added

- **Extension contract and telemetry context (zero-dependency).** `new NL2SpelEngine({ extensions, telemetry })` accepts lifecycle `hooks`, append-only `promptEnrichers`, onion `llmMiddleware` and an `onDiagnostic` sink; `generate()` accepts per-call `telemetry` with `requestId`, span/log `attributes` and metric `dimensions`. Hooks are awaited in registration order and emit a typed union (`schemaVersion: 1`) covering generation start, layer decisions, validation, prompt enrichment, LLM calls, self-correction and completion or failure; all extensions fail open and never change a result or error. Reserved telemetry names (`nl2spel.*`, `gen_ai.*`, `error.type`, `exception.*`), invalid keys and values over the documented limits are dropped with a diagnostic. Without extensions or telemetry no session, request id or event object is created. See `docs/extensions.md`.
- **Stable error codes in core.** `NL2SPEL_ERROR_CODES` exports `NL2SPEL_LOW_CONFIDENCE`, `NL2SPEL_NO_PROVIDER`, `NL2SPEL_ALL_PROVIDERS_FAILED`, `NL2SPEL_OFFLINE_UNMATCHED` and `NL2SPEL_UNCONVERTIBLE_CLAUSE`; use `codedError()` to create plain errors carrying one of them. `validation.completed` events include the validation `durationMs`.
- **OpenTelemetry adapter `@agentix-e/nl2spel-otel`.** Optional package implementing the core extension contracts with traces (`nl2spel.generate` root, layer/validation/self-correction/enrichment child spans and GenAI `chat <model>` CLIENT spans with context propagation), metrics (the two standard GenAI histograms with pinned bucket advice plus `nl2spel.*` generation, validation, self-correction, refusal and hook-error instruments) and structured logs (`nl2spel.response.refused`, `nl2spel.llm.error`, opt-in `nl2spel.validation.failure`, `nl2spel.hook.error`). Host `attributes` reach spans and logs, host `dimensions` reach metrics with an optional allowlist; captured content is off by default and guarded by a sentinel privacy test. GenAI semantic-convention names and buckets are pinned in one module (`genai-2026-12-30`) with snapshot tests. See `docs/observability.md` and `packages/nl2spel-otel/README.md`.

### Changed

- **Unified package versioning.** `@agentix-e/nl2spel`, `@agentix-e/nl2spel-openai`,
  `@agentix-e/nl2spel-webllm` and `@agentix-e/nl2spel-otel` are released together at
  1.6.0; the provider packages and the OpenTelemetry adapter require
  `@agentix-e/nl2spel` `>=1.6.0`. The metadata test keeps all four versions and
  peer ranges in lockstep.

## [1.5.0] — 2026-12-30

### Added

- **Engine options that previously did nothing now take effect.** `debug`
  populates `GenerateResult.debugInfo` (pattern, intent, template, provider,
  corrections); `minConfidence` enforces a caller-side floor; `enableValidation`,
  `enableSelfCorrection` and `language` are forwarded to the router per call;
  the constructor's `patternMinConfidence` is honoured in `offlineOnly` mode.
  `StrategyRouter#generate` accepts an optional `GenerateRuntimeOptions`
  fourth argument.
- **`patternExpressesWholeSentence`** — shared predicate treating both `logic`
  and `elvis` patterns as whole-sentence answers, so `用户名或者匿名用户` resolves
  to `#name ?: '匿名用户'` instead of failing decomposition.
- **Unicode reference support in the context stage.** `#金额`, `#order.金额`,
  `@订单服务` and self-comparisons are now matched and validated; they were
  invisible to the ASCII-only `\w` scan and rejected as unknown references.
- Regression suites: `regression-fixes.test.ts` in all three packages, plus the
  full verified-phrasing table from `docs/user-guide.md` in
  `nl-to-spel-corpus.test.ts` (140 assertions per run). The `isAscii` skip guards
  are gone now that `@agentix-e/spel-ts` 2.0.2 parses Unicode identifiers.
- **Offline evaluation harness (`packages/nl2spel/eval/`).** A versioned fixture
  corpus (93 cases across 12 categories), 24 perturbation cases (whitespace,
  punctuation, synonyms, word order, mixed language, particles) and a committed
  metric baseline. The runner evaluates the real offline engine, checks semantic
  equivalence through `@agentix-e/spel-ts` when fixtures are supplied, reports
  exact/semantic/refusal recall/false-answer/selective-accuracy/coverage and
  p50/p95 latency, and exits non-zero when any metric regresses against the
  baseline. Commands: `pnpm --filter @agentix-e/nl2spel run eval` (gate) and
  `eval:update` (rewrite baseline). CI runs the gate on every push.
- **Six more built-in patterns (63 → 69).** Postfix comparisons (`大于1000的金额`),
  `是否` question forms for equality, permissions and boolean properties, and
  negated boolean forms (`开关不是true` → `#开关 == false`). Comparison, count,
  collection-size and range patterns accept thousands separators (`1,000`) and
  Chinese numerals (`一千`, `十八`) through `ChineseNumberParser`.
- **More clause connectors and precedence regrouping.** `和` (outside a range),
  Chinese commas and semicolons, and trailing punctuation all split or delimit
  clauses; `and` binds tighter than `or` and every operand is parenthesised.
  Leading condition words (`如果`/`假如`/`假设`/`若`/`当`) and sentence-final
  particles (`吗`/`呢`/`吧`/`啊`/`呀`/`嘛`) are stripped before matching.
- **Per-file coverage gate.** Every source file — not just each package — meets
  ≥ 95% statements, branches, functions and lines.
- **Shared provider conformance suite (`providerContractChecks`).** A scripted
  harness plus nine checks — capability declaration, availability, response
  shape, retry on transient failure, `maxRetries` limit, credential redaction,
  timeout, cumulative streaming and failed-stream rejection. Both provider
  packages run the same suite; OpenAI against a local HTTP fixture, WebLLM with
  only its engine boundary stubbed. The OpenAI live suite gained an end-to-end
  smoke through the real `PromptBuilder` and `ValidationPipeline`.
- **Security consumption guide (`docs/security.md`).** Generation is not
  evaluation: validation is not a sandbox, `StandardEvaluationContext` must not
  see untrusted expressions, and the guide covers `SimpleEvaluationContext` in
  read-only data-binding mode, length limits, AST allowlisting, avoiding
  template concatenation and the Spring advisories that touch SpEL evaluation
  (cross-linked by CVE identifier). `SECURITY.md` now points to it and records
  the provider contract and evaluation gates as automated controls.

### Changed

- **Unified package versioning.** `@agentix-e/nl2spel`,
  `@agentix-e/nl2spel-openai` and `@agentix-e/nl2spel-webllm` are released
  together at 1.5.0; both provider packages require `@agentix-e/nl2spel`
  `>=1.5.0`. A metadata test keeps the versions and peer range in lockstep.
- **`LLMGenerateOptions.retryDelayMs`** sets the base delay between retry
  attempts (default 1000 ms). OpenAI retries now use the same linear backoff as
  the shared contract expects; WebLLM honours `timeout`, `maxRetries` (default 0
  for local inference) and `retryDelayMs` instead of ignoring them.
- **Provider errors are actionable and redacted.** A timeout now rejects with
  `Request timed out after <n>ms` instead of a bare abort, and both providers
  normalise non-`Error` rejections into an `Error`. The OpenAI-compatible
  provider replaces the configured API key with `[REDACTED]` anywhere a backend
  or transport error echoes it, including streaming failures.

### Fixed

- **Pattern shadowing.** `CN-PERM-ROLE` no longer claims any `<subject>是<value>`
  sentence, so `订单状态是已发货` is equality (`#订单状态 == '已发货'`) and
  `账号是否是Admin类型` is a type check (`#账号 instanceof T(Admin)`).
  Collection patterns are restricted to collection fields and outrank the generic
  comparison/null patterns, so `订单列表为空` is `#订单列表.isEmpty()`,
  `订单列表数量大于10` style inputs use `.size()`, and scalar `备注为空` is still a
  null check. `CN-EQ-STATUS` ignores `是否` and boolean literals; `CN-BOOL-TRUE`
  and `CN-BOOL-FALSE` require explicit truth words; `CN-LOGIC-NOT` outranks
  `contains`, making `不是有效` become `!(有效)`.
- **Template output.** `RANGE-BETWEEN` emitted `{{18, 60}}`; boolean templates
  turned `订单状态是已发货` into `#order.status == true`; templates with
  unfilled placeholders were returned by `offlineOnly` as `${left}` expressions.
  Ranges use single braces, boolean templates require an explicit truth word or
  question form, and the engine refuses a template with unfilled slots.
- **Slot substitution.** `PatternMatcher#fillTemplate` performed chained string
  replacements, interpreting `$&`/`$1` in captured values and stripping `{x}`
  from literal values. It now substitutes in one pass with a replacer function.
- **Providers.** `OpenAICompatibleProvider` no longer parses the body as JSON
  before checking `response.ok` (non-JSON gateway errors crashed), retries only
  retryable errors (408/429/5xx/transport), reads stream lines with a buffer so
  chunks split across reads reassemble, handles trailing lines without a newline,
  applies a timeout to streaming, and reports stream error events. `WebLLMProvider`
  resets a failed initialization promise so initialization can be retried, awaits
  `unload()` in `dispose()`, and no longer double-initializes in `generateStream`.
- **GBNF generator.** `restrictTo: 'number' | 'string'` now selects the matching
  root rule, and the hard-coded identifier vocabulary is gone: only identifiers
  declared by the schema are injected.
- **Tail punctuation trimming is linear time.** The clause splitter's trailing
  separator scan is now a character loop instead of a regex, removing the
  polynomial-backtracking path CodeQL flagged as `js/polynomial-redos`.
- **Range template/pattern parity** and stale documentation claims across
  `README.md`, `docs/architecture.md`, `docs/user-guide.md`, package READMEs and
  the CI landing page.
- **Partial answers and pattern shadowing found by probing.** A clause after a
  Chinese comma, semicolon or `和` was dropped (`金额大于1000，订单状态是已发货`
  answered only `#amount > 1000`); `订单列表不为空` was read as `为空` with a field
  ending in `不`; `不低于100的金额` became `#不 < 100`; `订单是否已支付` was read as
  an `instanceof` check; `开关不是true` compared to the string `'true'`; English
  `items is empty` was shadowed by the null pattern; `订单列表数量不小于10` stopped
  at the generic comparison pattern. Parenthesised logic (`!(a and b)`) is now
  refused instead of emitting unbalanced output, and Chinese ranges
  (`年龄在18和60之间`) are no longer split on `和`. All of these are pinned in
  `regression-round2.test.ts` and the 140-assertion end-to-end corpus.

### Changed

- **`@agentix-e/spel-ts` is a real dependency**, not an optional peer. The
  validation pipeline imports its tokenizer at runtime.
- Dependencies and CI actions refreshed: `typescript ^5.9.3`, `vitest ^4.1.12`,
  `@vitest/coverage-v8 ^4.1.12`, `vite ^8.4.6`, `esbuild ^0.28.1`,
  `minimatch >=11.0.8` (with a `pnpm patch` for `typedoc@0.28.20`, which still
  calls the removed `Minimatch#matchOne`), GitHub Actions pinned to current
  SHAs. `pnpm audit` reports no known vulnerabilities.
- `benchmark.mjs` now also measures template generation and validation, and exits
  non-zero when an SLO is missed so CI enforces it.
- Test suite now spans 1210 core tests, 80 OpenAI-provider tests (+17 optional
  live integration tests) and 92 WebLLM tests; the CI workflow runs the offline
  evaluation gate alongside coverage, and the README, user guide, architecture
  notes and package READMEs are synchronised with the implementation.

## [1.4.1] — 2026-09-14

### Fixed

- **A context schema that declared a root without a `fields` map crashed the type stage.**
  `validateTypes` read `Object.entries(contextSchema.root.fields)` directly, so an incomplete but
  legal schema — a root named with nothing under it — threw a `TypeError` out of the pipeline
  instead of being validated. The context stage below already tolerated the same input with
  `root?.fields ?? {}`, and the two now agree.
- **The trailing-punctuation strip was quadratic in the input, and the input is a prompt.** It ran
  `replace(/[，,。.!！?？;；:：]+$/, '')`, which retries the quantified class from every offset when
  the text does not end in the run the anchor is looking for: measured at 2.5 ms for 2 000
  characters and 155 ms for 16 000, four times the work for twice the input. Since the text is
  whatever a caller passes as natural language, a long prompt was a denial of service. It is a
  single backward scan now, and the text it produces is unchanged — asserted against every builtin
  pattern's own examples rather than a hand-written list.

### Changed

- `@agentix-e/spel-ts` moves to **2.0.2** in the lockfile. The declared range already allowed it.
  The suite passes against the new version: 901 tests, run after the move.

## [1.4.0] — 2026-09-13

### Added
- `pattern/clause-splitter.ts` — splits a compound sentence on its top-level
  logical connectors and converts each clause independently, so a rule that joins
  conditions is no longer answered with only its first clause. Exports
  `splitClauses`, `decompose` and `UnconvertibleClauseError`.
- `PatternMatcherOptions.fieldPolicy` (`'passthrough' | 'strict'`), default
  `passthrough`, with `UnmappedFieldError` for the strict setting.
- `PatternMatchResult.unmappedFields` — the field words emitted verbatim because
  the dictionary had no entry, so the guess is never silent.
- `docs/architecture.md` — pipeline stages, the guarantees of each entry point,
  the field-resolution policy and the validation stages.
- `docs/user-guide.md` — the verified natural-language phrasings and their SpEL,
  the field policy, and the known limitations.
- `builtin-patterns.contract.test.ts` — asserts every built-in pattern reproduces
  its own declared `examples`, in isolation. This is the pattern specification.
- `nl-to-spel-corpus.test.ts` — asserts the expression a caller actually receives
  for a corpus of rules, end to end, where pattern priorities and clause
  decomposition decide the outcome.
- `clause-splitter.test.ts`, `field-policy.test.ts`,
  `validation-pipeline-strictness.test.ts`, `template-engine-null-intent.test.ts`.

### Changed
- Development and verification now run against `@agentix-e/spel-ts` 2.0.0. The peer
  range stayed `>=1.1.0` in this release; the package was later given a runtime
  dependency on `@agentix-e/spel-ts` (see Unreleased) because the validation
  pipeline imports its tokenizer.
- **A compound rule is refused rather than truncated.** A sentence joining
  conditions is decomposed; if any clause cannot be converted, the request fails
  with `UnconvertibleClauseError` naming that clause. Previously
  `金额大于1000且订单已确认` returned `#amount > 1000`, silently dropping the
  confirmation requirement. `and` is grouped to bind tighter than `or`, and every
  operand is parenthesised.
- **A pattern tagged `logic` is preferred over decomposition**, so `a and b` still
  becomes `(a) and (b)` rather than being split into unconvertible clauses.
- **Coverage thresholds raised to 95 on all four dimensions in all three
  packages.** They were previously 90 for functions and lines everywhere, and 92
  or 93 for statements and branches in the provider packages.
- `validation-pipeline.ts` — literal boundaries no longer come from the engine's
  lexer, so a validation verdict no longer depends on the engine build being able
  to lex the expression. A lexer failure in the completeness gate is no longer
  read as truncation.

### Fixed
- **Range templates emitted a nested list.** `CN-RANGE-BETWEEN` and
  `EN-RANGE-BETWEEN` rendered `{{18, 60}}` instead of `{18, 60}`, so every range
  rule was rejected by the engine.
- **`AutoFixer` corrupted valid expressions.** It applied whole-string regexes
  with no awareness of string literals and "balanced" brackets by counting
  delimiters over the whole string, so it rewrote literal contents and appended
  closers for delimiters it could only see inside literals — 4 of 9 valid
  expressions were corrupted. Rewrites now apply only outside literals, and the
  delimiter-counting repair is gone.
- **The validation pipeline could not reject anything.** The type, semantic and
  context stages pushed only warnings, while the verdict was computed from the
  error list, so they were decorative: a truncated expression and an unknown
  schema field both passed. Each stage now has a severity, a supplied
  `contextSchema` makes an unresolved reference an error, and a final stage
  rejects an expression that is manifestly incomplete.
- **`不为空` produced `== null`.** The emptiness heuristic matched the negated
  phrasing too, so both templates scored equally and the first — `== null` — won.
  `非空` was not recognised as a null check at all, and the null templates leaked
  the placeholder `field` into their output.
- **Pattern field capture truncated Chinese field names.** `订单金额大于1000`
  yielded `#订单 > 1000`: the lazy field group stopped early and the optional
  operator-noun group swallowed the rest. Several patterns also failed to match
  their own declared examples, and the selection and projection templates emitted
  malformed SpEL.

## [1.3.0] — 2026-07-19

### Added
- Open Graph tags, a meta description, a "What is X" section and an FAQ for the
  landing page and the API documentation.

### Changed
- `LLMCapabilities` no longer carries `cost` or `latency`. Provider ordering is
  external, so a provider is described by what it can do rather than by figures
  that could not be substantiated; the README lost the claims that rested on them.
- The `exports` order and the `.npmrc` were corrected, and the benchmark imports
  repaired.

## [1.2.2] — 2026-07-15

### Added
- CommonJS output: `tsup` now emits ESM and CJS, and the published `files` array
  covers what it produces.

### Fixed
- Offline templates left unfilled slots in their output; a slot with no value is
  now resolved with its default.

## [1.2.1] — 2026-07-15

### Fixed
- The arbitrary `ContextSchema` depth limit is gone. Extraction recurses to the
  bottom and detects circular references instead of stopping at a fixed depth.

## [1.2.0] — 2026-07-15

### Added
- Recursive `ContextSchema` extraction, which had stopped at the top-level
  properties.

### Changed
- Coverage thresholds raised to 95% on every dimension, and `vitest` moved to 3.x.
- The `spel-ts` dependency moved to `^1.2.0`.

## [1.1.2] — 2026-07-14

### Fixed
- Unused imports, configuration inconsistencies and type-safety defects.
- Cross-repository links, badges and version references made coherent.

## [1.1.1] — 2026-07-13

### Fixed
- **PromptBuilder English filter bug**: Replaced broken `.toLowerCase()` check with CJK character detection for accurate English/Chinese example filtering
- **CONTRIBUTING.md branch name**: Changed all `main` references to `master` to match actual default branch
- **AutoFixResult redundant field**: Removed unused `fixed` field from `AutoFixResult` interface
- **SelfCorrectionLoop duplicate logs**: Fixed duplicate attempt=0 log entries in correction loop
- **Sub-package peerDeps**: Changed `workspace:*` to `>=1.1.0` in `nl2spel-openai` and `nl2spel-webllm` peerDependencies for npm compatibility
- **Phantom peerDependencies**: Removed unused `ai` and `@ai-sdk/openai` from `nl2spel-openai` peerDeps
- **GBNF dead code**: Commented out unused GBNF generation call in WebLLM provider
- **Documentation**: Updated stale test counts (534/73 core/webllm) and pattern count (63)

## [1.1.0] — 2026-07-12

### Changed
- **Type imports migration**: `PromptBuilder` changed from type-only to value import in `nl2spel-openai` to fix `require()` in ESM module
- **SelfCorrectionLoop fix**: Removed dynamic `require()` call in `defaultPromptBuilder()`, replaced with static ES module import

### Fixed
- **P0**: `require()` call in ESM module (`openai-compatible-provider.ts`) — replaced with static import
- **P0**: `workspace:*` in peerDependencies — replaced with `>=1.1.0` in both `nl2spel-openai` and `nl2spel-webllm`
- **P0**: Phantom peerDependencies (`ai`, `@ai-sdk/openai`) removed from `nl2spel-openai`
- **P1**: Dead vitest coverage exclusions (`SpelEvaluator.ts`, `src/strategy/strategies/**`) removed

### Dependencies
- **`@agentix-e/spel-ts`**: Made optional peer dependency in core package
- Sub-packages bumped to v1.1.0 to match core

## [1.0.0] — 2026-07-12

### 🏗 Architecture
- **Removed redundant GPU detection layer** — `webgpu-detector.ts` deleted; WebLLM's `CreateMLCEngine` handles GPU detection natively
- **Removed dead code**: `determineGPULevel()` (unused return value), `ensureInitialized()` (inlined)
- WebLLM package: 4 → 3 source files (net -475 lines)

### 🧪 Testing
- **650 vitest tests** across 19 test files (534 core + 43 openai + 73 webllm)
- **2 Playwright browser tests** in real Chromium (model-configs)
- **Real DeepSeek integration tests** — 1 test (16 skipped when API key absent) covering comparison, null, logical, range, collection, permission, streaming, error handling
- **Mocked fetch tests** — 42 tests for OpenAI provider (generate, stream, error paths, retry)
- **Core**: 99.67% statements / 95.45% branches / 100% functions
- **OpenAI**: 100% statements / 98.85% branches / 100% functions
- **WebLLM**: 100% statements / 98.73% branches / 100% functions

### 🔧 CI/CD
- **Single unified `ci.yml`** — 6 jobs: Lint/TypeCheck, Tests/Coverage, Benchmark, Browser Tests, API Docs, GitHub Pages
- **Dual Pages deployment** — workflow deploy + gh-pages branch fallback
- **GitHub Pages** — Home, User Guide, API Docs, Coverage Report, Benchmark Report
- **Local=CI zero drift** — husky pre-commit mirrors CI quality gates
- **Playwright browser tests** in CI pipeline

### 📦 Release
- **Trusted Publisher (OIDC)** via `release.yml` — Node 24 + npm 11.x native OIDC, no stored tokens
- **Skip already-published** versions
- **npm provenance** attestation

### 🔒 Security
- `.env` / `.env.*.local` gitignored
- API key never in code or CI logs
- GitHub secret masking for `DEEPSEEK_API_KEY`

### 🧹 Code Quality
- Auto-fixer: removed unreachable `??` fallbacks → 100% branches
- Provider-registry: restructured sort for clean branch detection
- GBNF generator: removed unreachable else branch and unused fieldRule
- OpenAI provider: removed unreachable `??` in throw, stream path
- TypeScript strict mode, zero errors
- Prettier 100% formatting consistency
- English-only documentation

---

## [0.1.0] — 2025-07-10

### Added

#### Core Engine (`@agentix-e/nl2spel`)
- `NL2SpelEngine` — main engine with `generate()`, `generateBatch()`, `explain()`; `offlineOnly` mode via `generate(nl, { offlineOnly: true })`
- `PatternMatcher` — Layer 0 pattern matching with 40+ built-in patterns in Chinese & English
  - 12 pattern groups: Comparison, NullCheck, Permission, Logical, String, Collection, Range, Elvis, TypeCheck, Boolean, Date, Selection/Projection (63 built-in patterns)
  - Support for custom pattern registration via `engine.registerPattern()`
  - P99 latency < 1ms
- `IntentClassifier` — Layer 1 intent classification with 15 NLIntent types
- `TemplateEngine` — Layer 1 template filling with 15 template categories
- `StrategyRouter` — three-layer routing (Pattern → Template → LLM)
- `ValidationPipeline` — four-stage validation (Parse → Type → Semantic → Context)
- `AutoFixer` — automatic fix for 10 common LLM errors (=== → ==, && → and, etc.)
- `SelfCorrectionLoop` — up to 3 iterations of LLM re-generation with error feedback
- `PromptBuilder` — bilingual system prompts with 20 Few-Shot examples and SpEL EBNF
- `ContextExtractor` — extract ContextSchema from plain objects (no spel-ts dependency)
- `SchemaFormatter` — dual-format schema output (LLM-optimized + human-readable)
- `ChineseNumberParser` — Chinese number to Arabic conversion (一千二百三十四 → 1234)
- `ProviderRegistry` — LLM provider registration, ordering, and availability management

#### OpenAI Provider (`@agentix-e/nl2spel-openai`)
- `OpenAICompatibleProvider` — OpenAI-compatible API provider class
- 7 preset configurations: OpenAI, DeepSeek, GLM, Copilot, Hunyuan, MiniMax, Kimi
- Custom provider support for any OpenAI-compatible API
- Streaming support
- Automatic multi-provider fallback

#### WebLLM Provider (`@agentix-e/nl2spel-webllm`)
- `WebLLMProvider` — browser-local LLM inference via @mlc-ai/web-llm
- `GBNFGenerator` — dynamic GBNF grammar generation from ContextSchema
- 4 optimized models: Qwen 2.5 1.5B, Gemma 2 2B, Phi-3 Mini, Llama 3.2 3B
- `detectWebGPU()` — WebGPU availability detection
- `recommendModel()` — automatic model selection based on VRAM
- Model load progress callbacks
- Zero API cost

### Engineering
- 594 tests across 18 test files (502 core + 36 openai + 56 webllm)
- TypeScript strict mode with zero errors
- pnpm workspace monorepo structure
- Zero external dependencies in core package

---
*Format based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/).*
