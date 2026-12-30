# Using generated expressions safely

NL2SpEL **generates** SpEL source text; it never **evaluates** it. Those are two
different trust boundaries, and this page covers the second one.

A generated expression is untrusted text until you decide otherwise. Its input
may come from an end user, and an LLM provider can be steered by untrusted input
even when the prompt tells it to emit only an expression. If your input is
untrusted, evaluate the result only after validating it and only inside a
restricted `EvaluationContext`.

> **Offline does not mean safe to evaluate.** Layer 0 patterns are deterministic,
> but they still emit method calls (`.contains()`, `.size()`, `.isEmpty()`), type
> checks (`instanceof T(Admin)`), permission calls (`hasRole('...')`) and date
> constructors. None of that is a reason to hand the expression to a
> `StandardEvaluationContext`.

## What the library does and does not guarantee

| Component | What it gives you | What it does not give you |
|---|---|---|
| Generation (`NL2SpelEngine#generate`) | A structurally complete expression for the phrasing it recognises; a compound sentence is refused rather than half-answered | Evidence that the expression is safe to evaluate for your application |
| `ValidationPipeline#validate(expression, contextSchema)` | Syntax checks, unbalanced delimiter and JavaScript-operator detection, context-reference checks against the schema, incomplete-expression detection | A sandbox: it does not restrict methods, type references or resource consumption |
| `PatternMatcher` with `fieldPolicy: 'strict'` | Refuses to guess an unknown field name | Safety of the names you did declare |
| LLM providers | Timeouts, classified retries, and error messages that redact the configured API key (covered by the shared provider contract) | Trustworthiness of the model's output |
| Offline layers | No network call, no API key | Exemption from the rules below |

## Checklist for evaluating a generated expression

1. **Validate first, with a schema when you have one.** Run
   `ValidationPipeline` against the context schema (`NL2SpelEngine#extractContextSchema`
   builds one from a real object). A validation failure is a rejection, not a
   warning to ignore. Validation is a floor, not a sandbox.
2. **Cap the expression size.** Bound both the natural-language input and the
   generated expression (for example, reject expressions longer than a few
   hundred characters) before parsing. Length checks protect the parser and the
   evaluator; they do not replace evaluation limits.
3. **Use `SimpleEvaluationContext` in read-only data-binding mode** for boolean
   rules over plain data objects:

   ```java
   ExpressionParser parser = new SpelExpressionParser();
   EvaluationContext context = SimpleEvaluationContext.forReadOnlyDataBinding().build();

   Expression expression = parser.parseExpression(generated);
   boolean matches = Boolean.TRUE.equals(expression.getValue(context, order, Boolean.class));
   ```

   Spring's reference documentation describes `SimpleEvaluationContext` as
   excluding type references, constructors and bean references, and states that
   `StandardEvaluationContext` exposes the full SpEL language and must **never**
   be used with an expression from an untrusted source. That guidance applies
   here without qualification.

   `SimpleEvaluationContext` has had bypass fixes of its own — see
   CVE-2026-59430 (implicit conversion), CVE-2026-59283 (expression compilation)
   and CVE-2026-59431 below. Stay on a patched Spring release, do not register a
   `DefaultConversionService` or its default converters on the builder (register
   only the converters your rules need, via `withConverter`), and do not enable
   the SpEL compiler for expressions that untrusted input can influence.
4. **Keep the reachable object graph closed.** Read-only data binding only
   prevents *assignment*. A public no-argument method returning a value is
   indistinguishable from a property getter to SpEL, so a type that exposes a
   method with side effects exposes that method to the expression. Expose narrow
   DTOs with pure accessors rather than JPA entities, files, queues or other
   objects with action-shaped methods.
5. **Enable method resolution only deliberately.** `hasRole('...')`,
   `.contains(...)` and `.size()` need a method resolver in the evaluation
   context. If your rules need them, register the smallest set of resolvers and a
   root object whose methods are all safe to call, and allowlist the method names
   you expect. Type checks (`instanceof T(...)`) need type references, which
   `SimpleEvaluationContext` excludes; decide explicitly whether those rules are
   supported rather than falling back to a full `StandardEvaluationContext`.
6. **Walk the AST before evaluating, when the risk warrants it.** Parse the
   expression, inspect `SpelExpression#getAST()` and allow only the node kinds
   your product can generate: literals, compound expressions, operators,
   property references, and calls to allowlisted methods. Reject type references,
   constructors, bean references, assignments, and selection/projection operators
   unless you explicitly support them.
7. **Never concatenate a generated expression into a template.** Do not
   interpolate the result into a larger SpEL expression, a `#{...}` template, a
   property placeholder or a configuration file — Spring's own positional
   placeholder handling has turned ordinary query arguments into evaluated SpEL
   (CVE-2026-123886). Compose the result with other conditions in code (evaluate
   separate expressions and combine the booleans), not by string joining.
8. **Do not reuse a parsed `Expression` across contexts with different security
   settings.** Parse for the context you will evaluate in; Spring's documentation
   explicitly does not support evaluating one parsed expression first against a
   privileged context and later against a restricted one.
9. **Treat the expression as user data.** Store it with the rule's owner, do not
   treat it as trusted configuration, and keep credentials out of prompts and
   logs. Provider error messages redact the configured API key, but a key should
   still only ever live in the environment or a secret store.
10. **Stay on patched Spring versions.** SpEL evaluation itself has received
    security fixes; see the advisories below and keep Spring Framework at a
    current patch release. Newer lines also enforce evaluation limits such as
    `maxOperations`; tune limits with care because raising them weakens the
    mitigation.

## Spring advisories touching SpEL evaluation

Spring publishes these on its security advisory pages. Consult each advisory for
affected versions, fixed versions and its own mitigation; this page only
cross-links the identifiers and does not restate their details.

Core SpEL evaluation and `SimpleEvaluationContext`:

- [CVE-2024-38808](https://spring.io/security/cve-2024-38808)
- [CVE-2026-41850](https://spring.io/security/cve-2026-41850)
- [CVE-2026-41851](https://spring.io/security/cve-2026-41851)
- [CVE-2026-41852](https://spring.io/security/cve-2026-41852)
- [CVE-2026-59283](https://spring.io/security/cve-2026-59283)
- [CVE-2026-59430](https://spring.io/security/cve-2026-59430)
- [CVE-2026-59431](https://spring.io/security/cve-2026-59431)

Framework features that evaluate SpEL in a broader context — relevant to the
"no concatenation, no untrusted placeholder" rules above:

- [CVE-2025-41243](https://spring.io/security/cve-2025-41243)
- [CVE-2025-41253](https://spring.io/security/cve-2025-41253)
- [CVE-2026-59273](https://spring.io/security/cve-2026-59273) (Spring Security)
- [CVE-2026-123886](https://spring.io/security/cve-2026-123886) (Spring Data Elasticsearch)

The Spring Framework reference section on
[evaluation](https://docs.spring.io/spring-framework/reference/core/expressions/evaluation.html)
includes its current "Security Considerations" text and should be treated as
authoritative for evaluation-context configuration.

## Reporting a problem in this library

If NL2SpEL itself leaks a credential, breaks the framing of a prompt, or produces
an expression outside what it documents it can produce, report it through the
private channel described in [SECURITY.md](../SECURITY.md). The safety of
evaluating a generated expression in your own application is your decision and
sits outside that policy.
