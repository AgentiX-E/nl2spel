# Architecture

How a natural-language rule becomes a SpEL expression, what each stage
guarantees, and where the extension points are.

## Pipeline

```
natural language
      │
      ▼
┌──────────────────┐
│ Clause splitting │  a sentence that joins conditions is split on its
│                  │  top-level logical connectors, honouring quotes and
│                  │  bracket depth
└────────┬─────────┘
         │  one clause per condition
         ▼
┌──────────────────┐
│ Layer 0          │  69 bilingual patterns, each a regex plus a template.
│ Pattern matching │  Sub-millisecond. No network, no model.
└────────┬─────────┘
         │  no match
         ▼
┌──────────────────┐
│ Layer 1          │  15 intents, each mapping to one or more templates.
│ Semantic templates│  Also offline.
└────────┬─────────┘
         │  no match
         ▼
┌──────────────────┐
│ Layer 2          │  LLM providers: DeepSeek, OpenAI-compatible endpoints,
│ LLM generation   │  or a browser-local model via Layer 3 (WebLLM + GBNF).
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│ Validation       │  parse → type → semantic → context, then a final
│                  │  "the expression must parse" gate.
└────────┬─────────┘
         │
         ▼
   SpEL expression
```

`NL2SpelEngine` is the entry point. `NL2SpelEngine#generate` with
`{ offlineOnly: true }` stops after Layer 1 and never touches the network.

## The property that matters most: never answer with a partial rule

The comparison patterns are not anchored at the end of their input, because a
sentence may carry trailing matter a pattern should ignore. That makes them match
a *prefix*, and matching a whole sentence with one of them answers only the first
condition of a compound rule:

```
金额大于1000且订单已确认   ->  #amount > 1000      # the 且 half is gone
```

The result parses, so validation has nothing to complain about, and the caller
receives a materially weaker rule than the one they asked for. A wrong answer that
looks right is worse than an error, so the pipeline is built to make this
impossible:

- A compound sentence is **decomposed**, and each clause is converted
  independently. The operands are joined with `and`/`or` and every operand is
  parenthesised, so the meaning does not depend on the reader knowing that SpEL
  binds `and` tighter than `or`.
- A pattern tagged `logic` or `elvis` is the exception: it expresses a
  conjunction, disjunction or default value as a single SpEL expression
  (`a and b` → `(a) and (b)`, `name or Guest` → `name ?: 'Guest'`), so it does
  represent the whole sentence and is preferred over decomposition.
- If any clause cannot be converted, the whole-sentence match is **not** used as a
  fallback — that match is the truncation being prevented. The request fails with
  `UnconvertibleClauseError`, which names the clauses it could not convert.
- A trailing connector (`金额大于1000且`) leaves an empty clause, which is
  likewise refused rather than dropped.
- A pattern tagged `and` or `or` already joins raw operands; its result is
  regrouped from the input so operator precedence is explicit, and if that is
  impossible the match is discarded in favour of the remaining layers.

The decomposer is conservative about what counts as a connector. `和` is a range
separator in `价格在10和20之间` and an English `and`, a comma or `和` directly
between two numerals belongs to `between 100 and 500` or to a thousands separator
(`1,000`), not to a conjunction. Connectors inside string literals (`'A and B'`)
or brackets (`(a and b) or c`) are not split points.

Top-level connectors are the Chinese conjunctions (`且`, `并且`, `同时`, `而且`,
`和`), clause punctuation (`,` / `，` / `;` / `；`), the disjunctions (`或`, `或者`,
`要么`), and the English `and` / `or`. Clauses are regrouped with `and` binding
tighter than `or`, matching SpEL grammar, so `a or b and c` becomes
`(a) or ((b) and (c))` and every operand carries explicit parentheses. A logic
pattern whose connector is only inside parentheses (`!(a and b)`) has no top-level
clause structure to regroup; it is refused instead of emitting unbalanced output.

## Entry points and what each guarantees

| Entry point | Behaviour on a compound sentence |
|---|---|
| `NL2SpelEngine#generate` | Decomposes; refuses rather than truncating. |
| `StrategyRouter#generate` | Same. |
| `StrategyRouter#decomposeClauses` | Decomposes, or returns `null` when there is no top-level connector. |
| `PatternMatcher#match` | **Single-pattern primitive.** Converts one clause; it does not decompose. Prefer the engine or router for natural-language input. |
| `splitClauses` / `decompose` | The decomposer itself, exported for callers assembling their own pipeline. |

## Field resolution

A natural-language field word has to become the identifier the caller's context
actually uses, and the library cannot know that name. The resolver keeps a
dictionary of common words (`金额` → `amount`, `备注` → `remark`, …) and:

- an **ASCII** word is already an identifier and is emitted unchanged;
- a **dictionary** word is emitted as its English identifier;
- an **unknown** word is emitted verbatim — which is legal Spring, since
  `Character.isLetter` accepts any Unicode letter — and reported in
  `PatternMatchResult.unmappedFields`.

`PatternMatcherOptions.fieldPolicy` chooses what happens instead of emitting an
unknown word verbatim:

| Policy | Unknown word | Use when |
|---|---|---|
| `passthrough` (default) | emitted verbatim and reported | your schema names fields in Chinese, or you will check them yourself |
| `strict` | raises `UnmappedFieldError` | you would rather fail than emit a name nothing resolves |

Only a field word the matcher *captured* is held to the policy. When a pattern has
no `field` capture group the matcher infers the field from the whole sentence,
which is a guess at a word nobody named, and rejecting those would refuse ordinary
phrasings.

## Validation

`ValidationPipeline#validate(expression, contextSchema?)` runs five stages. A
stage rejects by producing an **error**; warnings never change `valid`.

| Stage | Rejects |
|---|---|
| parse | empty input; unbalanced brackets; a JavaScript operator SpEL does not have (`===`, `!==`, `&&`, `\|\|`); anything the configured evaluator cannot parse |
| type | *(advisory only today)* |
| semantic | *(advisory only today)* |
| context | a reference absent from a supplied `contextSchema`; a field absent from `contextSchema.root`; an undeclared bean |
| final | an expression that is manifestly incomplete, such as one ending in an operator |

References are matched with Unicode identifiers, so `#金额` and `#order.金额`
are checked like their ASCII equivalents.

The context stage needs a schema: without one, a typo such as `#unknownRef` and a
legitimate runtime variable such as `#currentUser` are indistinguishable, and
rejecting unknown names would reject valid SpEL. Supply a `contextSchema` —
`NL2SpelEngine#extractContextSchema` builds one from a real object — to get hard
failures on unresolved references.

A dotted-free reference is accepted when it names a declared variable, function,
root object, **or a field of the root**. The last case exists because the built-in
patterns emit `#amount` rather than `#root.amount`.

Bracket balance is computed on the expression with string-literal contents masked,
so a delimiter inside a literal is not counted: `#re matches '\d+('` is valid and
is not reported. Literal boundaries come from a quote-state scan, which is exact
for SpEL — a quote character is always a literal delimiter — and does not require
the engine to be able to lex the expression at all. That matters because the parse
gate asks the lexer for the final token to spot a trailing operator, and an engine
build that cannot lex a field name in Chinese would otherwise turn a capability
gap into a "truncated" verdict. When the lexer fails, the only conclusion drawn is
that an unterminated string literal makes the expression incomplete; whether the
expression is *valid* for that engine is the parse stage's business, where the
caller supplies the evaluator.

## Extension points

| Goal | How |
|---|---|
| Add a rule pattern | `engine.registerPattern(pattern)` — see `PatternDefinition`; a pattern's `examples` are checked against it by the contract suite |
| Add an LLM provider | `engine.registerProvider(provider)` — implement `LLMProvider`, then run `providerContractChecks` against it |
| Enable parse-level validation | `engine.setSpelEvaluator(evaluator)` — `SpelEvaluatorAdapter` wraps `@agentix-e/spel-ts` |
| Supply schema context | `options.contextSchema`, or `options.context` with a plain object |
| Choose the field policy | `new PatternMatcher(patterns, { fieldPolicy })` |
| Cap LLM use | `options.offlineOnly`, or `config.patternMinConfidence` / `templateMinConfidence` |
| Control safety per call | `options.enableValidation`, `options.enableSelfCorrection`, `options.minConfidence`, `options.preferredProvider` |
| Inspect a decision | `options.debug` (`GenerateResult.debugInfo`) or `engine.explain(nl)` |
| Observe or enrich generation | `config.extensions` (hooks, prompt enrichers, LLM middleware, diagnostics) and `options.telemetry` — see [Extensions & telemetry](./extensions.md) |
| Emit OpenTelemetry signals | `createOtelExtensions()` from the optional `@agentix-e/nl2spel-otel` package — see [Observability](./observability.md) |

## Provider conformance

`LLMProvider` is both the plug-in point and a behavioural contract. The core
exports `providerContractChecks(harness)`: a list of named checks over a scripted
backend (`{kind:'text'}`, `{kind:'error', transient}`, `{kind:'hang'}`). A test
harness supplies the provider under test, an unconfigured instance, a prompt, the
credentials configured on it, and the outcome queue. Both bundled providers run
the same nine checks:

1. a complete capability declaration;
2. `isAvailable()` is boolean, stable, true when configured and false without
   credentials;
3. `generate()` trims output and returns the provider name, a model, non-negative
   usage and latency, and a valid finish reason;
4. a transient failure is retried and succeeds on the next attempt;
5. the retry loop stops after `maxRetries`;
6. an error message never contains a configured credential;
7. the timeout rejects promptly and explains the timeout;
8. `generateStream()` yields cumulative `accumulated` text and only the final
   chunk sets `done`;
9. a failed stream rejects without leaking credentials.

The OpenAI-compatible test drives a real local HTTP server, so timeouts abort a
real socket and streaming goes through SSE framing. The WebLLM test stubs only the
WebLLM engine boundary; the provider's timeout/retry loop and its GBNF grammar
generation are real. Each package's own suite additionally covers its
backend-specific error mapping. `docs/security.md` describes the evaluation-side
boundary that the library cannot enforce for the caller.

## Testing

Three layers guard the generation layer, and they answer different questions:

- `builtin-patterns.contract.test.ts` asserts every pattern reproduces its own
  declared `examples` **in isolation**. This is the specification.
- `nl-to-spel-corpus.test.ts` asserts the expression a caller actually receives
  for a corpus of rules, **end to end**, where pattern priorities and clause
  decomposition decide the outcome.
- The offline evaluation harness (`packages/nl2spel/eval/`) runs a larger fixture
  corpus with semantic-equivalence checks against `@agentix-e/spel-ts`, a
  perturbation suite (whitespace, punctuation, synonyms, word order, mixed
  language, particles), and a committed baseline that fails the build when any
  metric regresses. Run it with `pnpm --filter @agentix-e/nl2spel run eval`; update
  the baseline explicitly with `eval:update`.

All three are needed. A pattern can satisfy its isolated contract and still never
be reached, because a higher-priority pattern claims the input first; and a suite
can pass on exact strings while a semantically equivalent rewrite is still correct.
Coverage is gated at ≥ 95% per dimension for every package and for each source
file, with the evaluation harness and the contract kit included in the measurement.
