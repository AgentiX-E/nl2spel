# Phase 17 — paired live evaluation harness

Opt-in, gated evaluation of host-side Microglia recall-after-failure prompt enrichment
for `@agentix-e/nl2spel`. This directory is a standalone harness: it is not part of the
npm workspace or the publish set, and no `@agentix-e/nl2spel*` package imports or names
Microglia. It uses the public extension contracts (`GenerationHooks`, `PromptEnricher`,
`onDiagnostic`) and the public Microglia host API only.

## Pre-registered protocol

**Pre-registration status.** This protocol and `phase17-protocol.ts` were fixed before
any live call. The live run is opt-in, manual (`workflow_dispatch`), and gated on
explicit approval of the paid budget. Null, negative or inconclusive results must be
published as-is. No default-on change is proposed or permitted unless the pre-registered
gate below is met.

**Research question.** For LLM-route SpEL requests whose initial output fails
validation, does host-side Microglia recall-after-failure prompt enrichment (arm B)
improve final semantic correctness and validation validity compared with plain
`nl2spel` (arm A), using the same model, provider settings, prompt builder and
correction budget?

**Inputs and shipping state.** The pinned Microglia checkout is
`AgentiX-E/microglia` commit `edf3438513a302a6574a01239b015a33e7a60d8b`. The nl2spel
checkout is the commit running this workflow (recorded at runtime in `pinned.nl2spel`
of `paired-results.json`; the protocol was added on top of
`ff164478211f972e3146ec380340e75a0d375527`). The provider is
`@agentix-e/nl2spel-openai` `OpenAICompatibleProvider` with the `deepseek` preset and
model `deepseek-chat` unless `NL2SPEL_PAIRED_MODEL` overrides it; the model name is
recorded in the output. Provider defaults are used unchanged (temperature 0.1, top_p
0.9, max_tokens 512). Engine prompt language is the shipped default. The API supports no
seed parameter, so temperature-0.1 sampling noise is handled by pairing and repeated
runs. `DEEPSEEK_API_KEY` is read from the environment only and is never logged, written
or committed.

**Candidate pool.** `CANDIDATE_POOL` in `phase17-protocol.ts` holds 27 fixed English
requests (`Q01`–`Q27`) with a `ticket` root `ContextSchema` whose field names
(`statusCode`, `priorityCode`, `ageInDays`, `reopenCount`, `assigneeName`, `labelSet`,
`isEscalated`, `slaHours`) intentionally differ from the natural-language words in the
requests. Every request uses developer-style operators (`&&`, `||`, `!`). Every request
has one reference SpEL expression. Preflight verifies offline that every request reaches
the LLM layer through the real router path (not `offlineOnly`), every reference passes
`ValidationPipeline` with the schema, returns a non-constant boolean on the 19 fixed
evaluation rows, and is distinguishable from every other reference on at least one row.

**Priming.** Arm B uses a real `EmbeddedMemory` + `JsonlJournal` store, primed before
measurement with 25 synthetic development tasks that are distinct from all 27 challenge
tasks and use no provider call: 8 distinct tasks with
`run.outcome(false, 'context.CTX-UNKNOWN_FIELD')` plus
`task.complete({ status: 'abandoned', reasonCode: 'context.CTX-UNKNOWN_FIELD' })`, and
17 distinct tasks with a reasoned down-rating
`'field names not declared in the context schema'` (56 characters, below Microglia's
64-character reason-code limit), closed with `task.complete({ status: 'accepted' })`.
`mg.distill()` runs once. Preflight asserts a non-empty recall pack for every candidate;
the priming plan crosses Microglia's default activation thresholds (8 distinct tasks for
a 0.6-weight outcome code and 17 for a 0.55-weight reasoned down-rating).

**Pilot eligibility.** For each candidate, one arm-A-style generation runs with
correction disabled (`maxCorrectionAttempts: 0`) and a read-only observer hook, costing
exactly one provider call. A candidate is eligible for the challenge set if its first
`validation.completed` event (`origin: 'initial'`) is invalid and no `origin: 'initial'`
validation event is valid (i.e. AutoFix cannot repair it either). If fewer than 6
candidates are eligible, the trial ends as `inconclusive_insufficient_initial_failures`
and no main-trial calls are made; pilot records and spend are still reported.

**Main trial.** Selected candidates × 2 repetitions × 2 arms. Arm order alternates by
`(candidateIndex + repetition) % 2` (A then B, or B then A). Arm A is
`new NL2SpelEngine({ extensions: { hooks: [observer] } })` — a plain engine with the
same read-only observer hook used for both arms; the hook has no enricher or middleware
and cannot alter output. Arm B is the same engine with `MicrogliaAdapter` registered as
hook and prompt enricher, created over a **fresh clone of the identically primed store
for every run**, so evaluation runs cannot contaminate each other's memory. Both arms
share one budget-guarded provider instance and `maxCorrectionAttempts: 3`.

**Scoring.** Primary endpoint: **semantic correctness** — parsing and evaluating the
final expression on each of the 19 fixed rows (root `ticket` plus all schema field
variables bound) yields exactly the reference's boolean truth vector; parse/evaluation
failures, non-boolean results and harness errors score false. Secondary endpoints:
pre-registered exact match (`trim`, collapse internal whitespace, drop a trailing
semicolon; case-sensitive), final `ValidationPipeline` validity with the schema,
initial-invalid rate, correction-attempt counts, failed-run rate, refusal rate (failed
runs whose error code is `NL2SPEL_UNCONVERTIBLE_CLAUSE`, `NL2SPEL_OFFLINE_UNMATCHED` or
`NL2SPEL_NO_PROVIDER`), token usage and cost bound. A generation that throws is recorded
as a failed run and scores not correct.

**Statistics and gate.** Per-pair differences (B − A) are analysed with a deterministic
percentile bootstrap 95% confidence interval (10,000 resamples, Mulberry32 seed 17000)
and an exact two-sided McNemar p-value on discordant pairs. The pre-registered gate for
any default-on change is: primary semantic accuracy delta > 0 **and** the lower 95%
bootstrap CI bound > 0. Any other result (null, negative, inconclusive) keeps the
harness opt-in and is reported as-is.

**Cost controls.** Upper-bound prices are CNY 3 per million input tokens (cache-miss
upper bound) and CNY 9 per million output tokens, with a 512-token output ceiling.
Token estimates for reserves are conservative: CJK characters 1.5 tokens each, other
characters one token per three, rounded up. Before every provider call the wrapper
reserves the call's worst-case cost bound; it aborts before sending if the next call
would exceed the **CNY 10 hard cap** or the **600-call ceiling**, and the whole trial
stops on such an abort. Preflight computes a worst-case bound for 27 pilot calls plus
27 × 2 × 2 × 4 calls = 459 calls at the maximum initial prompt plus a 1600-token
correction/enrichment margin (computed: CNY 6.23) and refuses to start if it exceeds the
cap. Every observed usage is reported with its upper-bound cost; no embeddings or other
paid services are used (Microglia's default memory is local lexical).

**Limitations fixed in advance.** Two repetitions and at most 27 paired units give a
small sample; the bootstrap CI is the pre-registered uncertainty statement. Synthetic
priming feedback is used instead of generating development tasks with a model, which
tests the recall-after-failure mechanism rather than end-to-end feedback collection.
Cost is reported as an upper bound at cache-miss prices because cache hits are not
observable from the response usage. Provider-internal retries (the provider retries
transport, 408/429 and 5xx up to twice) may issue extra HTTP requests beyond the logical
call ceiling; the call ceiling counts logical `generate` calls and the token budget
covers all returned usage, while the pre-call reserve is based on the prompt estimate.
If the live provider is unreachable the trial reports an error rather than partially
measured pairs.

## Files

| File | Role |
|---|---|
| `phase17-protocol.ts` | Candidate pool, schema, 19 evaluation rows, primed plan, scoring helpers, paired statistics, price bounds |
| `adapter.ts` | Host-side `MicrogliaAdapter` over the public extension contracts |
| `run-paired-live.ts` | Preflight, pilot, paired trial, budget guard, analysis; supports `--dry-run` and `--smoke` |
| `resolve-hooks.mjs` | Node 22 resolution hook mapping bare specifiers to built package entry points |
| `tsconfig.json` | Strict type check config for the harness |
| `README.md` | This document |

## Execution (GitHub Actions)

The live run is the manual workflow `.github/workflows/phase17-paired-live.yml` in this
repository. It checks out this repository and the pinned Microglia commit, builds both,
typechecks and preflights in offline mode, then runs the paid step only when dispatched
with `confirm=run`. `DEEPSEEK_API_KEY` is supplied from repository/organization secrets
to that step only; the artifact `phase17-paired-results` contains `paired-results.json`.

```bash
gh workflow run phase17-paired-live.yml --ref master -f confirm=run
gh run watch
gh run download <run-id> -n phase17-paired-results
```

Local equivalent (clones the pinned Microglia checkout into `microglia/` inside this
repository, matching the workflow layout; requires `DEEPSEEK_API_KEY` in the environment
for the live run and Node 22 with native TypeScript support):

```bash
pnpm install --frozen-lockfile && pnpm -r build
git clone https://github.com/AgentiX-E/microglia.git microglia
git -C microglia checkout edf3438513a302a6574a01239b015a33e7a60d8b
(cd microglia && pnpm install --frozen-lockfile && pnpm exec tsc -p packages/microglia/tsconfig.json)
pnpm exec tsc -p harness/phase17/tsconfig.json
NL2SPEL_ROOT=$PWD MICROGLIA_ROOT=$PWD/microglia \
  node --import ./harness/phase17/resolve-hooks.mjs harness/phase17/run-paired-live.ts --dry-run
DEEPSEEK_API_KEY=... NL2SPEL_ROOT=$PWD MICROGLIA_ROOT=$PWD/microglia \
  node --import ./harness/phase17/resolve-hooks.mjs harness/phase17/run-paired-live.ts --output paired-results.json
```

Offline checks that make no network call:

```bash
node --import ./harness/phase17/resolve-hooks.mjs harness/phase17/run-paired-live.ts --dry-run
node --import ./harness/phase17/resolve-hooks.mjs harness/phase17/run-paired-live.ts --smoke
```

The live output `paired-results.json` contains preflight, pilot, main per-run records
(expressions, validation/error fields, tokens, cost bound, injection counts/pack hashes)
and the analysis; raw prompts and the API key are never written. `--smoke` replaces the
provider with a deterministic local provider over the real Microglia store and asserts
pilot selection, paired path, every arm-B injection, summary statistics and the gate.

This directory stays outside the workspace `packages/*`, so it cannot enter the publish
set or coverage gates. The `nl2spel-packages-free-of-microglia` evidence check in the
integration audit asserts that no `@agentix-e/nl2spel*` package imports or names
Microglia.
