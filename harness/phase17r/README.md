# Phase 17R — recall-path paired live evaluation harness

Opt-in, gated evaluation of the host-side Microglia **recall path** for
`@agentix-e/nl2spel`. Phase 17 evaluated recall-after-failure prompt enrichment
but its pilot found 0/27 initial validation failures with transparent schema
field names, so the recall path never executed. Phase 17R changes the schema
shape so the path executes, and pre-registers a new protocol (`phase17r-v1`).

This directory is a standalone harness: it is not part of the npm workspace or
the publish set, and no `@agentix-e/nl2spel*` package imports or names
Microglia. It reuses the Phase 17 host adapter (`../phase17/adapter.ts`) and
public extension contracts only.

## Phase 17R — recall-path paired live evaluation protocol (pre-registered)

**Pre-registration status.** The protocol and `phase17r-protocol.ts` are frozen
in the commit that introduces this directory (the evaluation output records
its exact pinned commit). The exploratory schema calibration below was
completed **before** freezing this protocol; it is instrument calibration on a
probe set distinct from the evaluation pool, not an evaluation result. The live
run is opt-in, manual (`workflow_dispatch` with `confirm=run`) and gated on the
paid budget.
Null, negative or inconclusive results must be published as-is. No default-on
change is proposed or permitted unless the pre-registered gate is met.

**Research question.** For LLM-route SpEL requests whose first attempt fails
`ValidationPipeline` with `context.CTX-UNKNOWN_FIELD` (and AutoFix cannot
repair it), does host-side Microglia recall-after-failure prompt enrichment
(arm B) — injecting the field-code mapping learned from a host clarification —
improve final semantic correctness and validation validity compared with plain
`nl2spel` (arm A), using the same model, provider settings, prompt builder and
correction budget?

### Exploratory schema calibration (before pre-registration)

Phase 17's transparent schema (`statusCode`, `priorityCode`, ...) yielded 0/27
initial validation failures with `deepseek-chat`. A calibration probe ran 15
probes across four schema designs on `deepseek-chat` in two workflow runs
(21 provider calls total, 23,697 input / 398 output tokens, cost bound
CNY 0.0747):

| Design | Probes | Initial validation result |
|---|---|---|
| Opaque root fields (`f01`..`f08`, root `ticket`) | 3 | 3/3 valid — the model guesses codes by type |
| TitleCase semantic root fields | 1 | 1/1 valid — the model copies the declared case |
| Synonym root fields (`state`, `daysOld`, ...) | 1 | 1/1 valid — the model maps to the synonym |
| Flat root (`ticket` declares no fields) + opaque variables (`#f01`..`#f08`) | 10 | **10/10 invalid** — the model writes `#ticket.<natural word>`, triggering `context.CTX-UNKNOWN_FIELD` |

One flat-variable probe (`#labels.contains(''vip'')`) was answered by the Layer
0 pattern path and made no provider call; the protocol preflight therefore
requires every evaluation candidate to reach the LLM layer through the real
router path (as in Phase 17).

**Schema and candidate pool.** `TICKET_SCHEMA` in `phase17r-protocol.ts` has a
root `ticket` with **no fields** and eight opaque variables `#f01`..`#f08`
whose mapping to ticket concepts is scrambled and unpublished to the model:
`f01=slaHours, f02=priorityCode, f03=isEscalated, f04=ageInDays,
f05=labelSet, f06=reopenCount, f07=statusCode, f08=assigneeName`. The 27
requests `Q01`–`Q27` are the Phase 17 English requests (each uses `&&`, `||`,
`!`); their reference expressions use the code variables. Preflight verifies
offline that every request reaches the LLM layer, every reference is valid
under the schema, returns a non-constant boolean on the 19 fixed evaluation
rows, and is distinguishable from every other reference on at least one row.

**Priming.** Arm B uses a real `EmbeddedMemory` + `JsonlJournal` store, primed
before measurement with 10 synthetic development tasks (no provider calls):
2 distinct tasks carrying the host clarification
`"What are the ticket field codes?" is clarified as: f01=slaHours, ...` (the
clarification trust 0.8 crosses the 0.6 activation threshold at the second
distinct task), and 8 distinct tasks with
`run.outcome(false, 'context.CTX-UNKNOWN_FIELD')` plus
`task.complete({ status: 'abandoned', reasonCode: 'context.CTX-UNKNOWN_FIELD' })`.
`mg.distill()` runs once. Preflight asserts that every candidate's recall pack
is non-empty **and** contains the field-code mapping text.

**Pilot eligibility.** For each candidate, one arm-A-style generation runs with
correction disabled (`maxCorrectionAttempts: 0`) and a read-only observer hook,
costing exactly one provider call. A candidate is eligible if its first
`validation.completed` event (`origin: 'initial'`) is invalid and no
`origin: 'initial'` validation event is valid (AutoFix cannot repair it). If
fewer than 6 candidates are eligible, the trial ends as
`inconclusive_insufficient_initial_failures` and no main-trial calls are made;
pilot records and spend are still reported.

**Main trial.** Selected candidates × 2 repetitions × 2 arms. Arm order
alternates by `(candidateIndex + repetition) % 2`. Arm A is
`new NL2SpelEngine({ extensions: { hooks: [observer] } })`. Arm B is the same
engine with `MicrogliaAdapter` registered as hook and prompt enricher, created
over a **fresh clone of the identically primed store for every run**. Both
arms share one budget-guarded provider instance and
`maxCorrectionAttempts: 3`.

**Scoring.** Primary endpoint: **semantic correctness** — evaluating the final
expression on each of the 19 fixed rows (root `ticket` plus all eight code
variables bound) yields exactly the reference's boolean truth vector;
parse/evaluation failures, non-boolean results and harness errors score false.
Secondary endpoints: pre-registered exact match (`trim`, collapse internal
whitespace, drop a trailing semicolon; case-sensitive), final
`ValidationPipeline` validity with the schema, initial-invalid rate,
initial-error-code counts, correction-attempt counts, failed-run rate, refusal
rate (error codes `NL2SPEL_UNCONVERTIBLE_CLAUSE`, `NL2SPEL_OFFLINE_UNMATCHED`,
`NL2SPEL_NO_PROVIDER`), token usage, arm-B injection counts/pack hashes and cost
bound. A generation that throws is a failed run and scores not correct.

**Statistics and gate.** Per-pair differences (B − A) are analysed with a
deterministic percentile bootstrap 95% confidence interval (10,000 resamples,
Mulberry32 seed 17100) and an exact two-sided McNemar p-value on discordant
pairs. The pre-registered gate for any default-on change is: primary semantic
accuracy delta > 0 **and** the lower 95% bootstrap CI bound > 0. Any other
result (null, negative, inconclusive) keeps the harness opt-in and is reported
as-is.

**Cost controls.** Upper-bound prices are CNY 3 per million input tokens
(cache-miss upper bound) and CNY 9 per million output tokens, with a 512-token
output ceiling. Token estimates for reserves are conservative: CJK characters
1.5 tokens each, other characters one token per three. Before every provider
call the wrapper reserves the call's worst-case cost bound; it aborts before
sending if the next call would exceed the **CNY 10 hard cap** or the
**600-call ceiling**, and the trial stops on such an abort. Preflight computes a
worst-case bound for 27 pilot calls plus 27 × 2 × 2 × 4 calls = 459 calls at
the maximum initial prompt plus a 2200-token correction/enrichment margin
(computed: CNY 7.03) and refuses to start if it exceeds the cap. All observed
usage is reported with its upper-bound cost; no embeddings or other paid
services are used. The 21 calibration calls are separate from, and prior to,
the evaluation run.

**Limitations fixed in advance.** Two repetitions and at most 27 paired units
give a small sample; the bootstrap CI is the pre-registered uncertainty
statement. The schema's opaque codes make the semantic mapping impossible to
derive without the host clarification, so this experiment tests whether the
recall path delivers useful injected knowledge, not whether a model can guess
an unlabelled schema. Synthetic priming feedback is used instead of generating
development tasks with a model. Cost is reported as an upper bound at
cache-miss prices. Provider-internal retries may issue extra HTTP requests
beyond the logical call ceiling; the ceiling counts logical `generate` calls
and the token budget covers all returned usage. If the live provider is
unreachable the trial reports an error rather than partially measured pairs.

## Files

| File | Role |
|---|---|
| `phase17r-protocol.ts` | Schema, code mapping, 19 evaluation rows, 27-candidate pool, priming plan, scoring helpers, paired statistics, price bounds |
| `run-paired-live.ts` | Preflight, pilot, paired trial, budget guard, analysis; supports `--dry-run` and `--smoke` |
| `calibrate-schema.ts` | Exploratory schema calibration probe (pre-registration instrument check; not part of the evaluation) |
| `resolve-hooks.mjs` | Node 22 resolution hook mapping bare specifiers to built package entry points |
| `tsconfig.json` | Strict type check config for the harness |
| `README.md` | This document |

## Execution (GitHub Actions)

The manual workflow `.github/workflows/phase17r-recall-live.yml` in this
repository checks out this repository and the pinned Microglia commit
(`edf3438513a302a6574a01239b015a33e7a60d8b`), builds both, typechecks and
preflights in offline mode, then runs the paid paired evaluation only when
dispatched with `confirm=run`. `DEEPSEEK_API_KEY` is supplied from
repository/organization secrets to the paid step only.

```bash
gh workflow run phase17r-recall-live.yml --ref master -f confirm=run
gh run watch
gh run download <run-id> -n phase17r-paired-results
```

Local equivalent (requires a Microglia checkout at `microglia/` inside this
repository, Node 22 and `DEEPSEEK_API_KEY` for a live run):

```bash
pnpm install --frozen-lockfile && pnpm -r build
git clone https://github.com/AgentiX-E/microglia.git microglia
git -C microglia checkout edf3438513a302a6574a01239b015a33e7a60d8b
(cd microglia && pnpm install --frozen-lockfile && pnpm exec tsc -p packages/microglia/tsconfig.json)
pnpm exec tsc -p harness/phase17r/tsconfig.json
NL2SPEL_ROOT=$PWD MICROGLIA_ROOT=$PWD/microglia \
  node --import ./harness/phase17r/resolve-hooks.mjs harness/phase17r/run-paired-live.ts --dry-run
DEEPSEEK_API_KEY=... NL2SPEL_ROOT=$PWD MICROGLIA_ROOT=$PWD/microglia \
  node --import ./harness/phase17r/resolve-hooks.mjs harness/phase17r/run-paired-live.ts --output paired-results.json
```

Offline checks that make no network call:

```bash
node --import ./harness/phase17r/resolve-hooks.mjs harness/phase17r/run-paired-live.ts --dry-run
node --import ./harness/phase17r/resolve-hooks.mjs harness/phase17r/run-paired-live.ts --smoke
```

The live output `paired-results.json` contains preflight, pilot, main per-run
records (expressions, validation/error fields, tokens, cost bound, injection
counts/pack hashes) and the analysis; raw prompts and the API key are never
written. `--smoke` replaces the provider with a deterministic local provider
over the real Microglia store and asserts pilot selection, the paired path,
every arm-B injection, summary statistics and the gate.

This directory stays outside the workspace `packages/*`, so it cannot enter the
publish set or coverage gates.
