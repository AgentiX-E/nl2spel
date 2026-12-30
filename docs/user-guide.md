# User Guide

What you can write, what you get back, and how to make the library strict about
the parts it cannot know.

## Quick start

```ts
import { NL2SpelEngine } from '@agentix-e/nl2spel';

const engine = new NL2SpelEngine();

// Offline: pattern and template layers only. No network, no API key.
const { expression } = await engine.generate('金额大于1000', { offlineOnly: true });
// '#amount > 1000'
```

Add an LLM provider only when you want the harder sentences handled:

```ts
engine.registerProvider(new OpenAICompatibleProvider({ /* … */ }));
const { expression } = await engine.generate('一个需要理解的复杂规则');
```

## Verified phrasings

Every row below is asserted by the test suite, so the table cannot drift from the
implementation. `{field}` is your schema's property name; the dictionary in
[Field names](#field-names) decides what a Chinese word becomes.

### Comparison

| You write | You get |
|---|---|
| `订单金额大于1000` | `#订单金额 > 1000` |
| `金额不小于100` | `#amount >= 100` |
| `订单金额小于500` | `#订单金额 < 500` |
| `金额不超过500` | `#amount <= 500` |
| `大于1000的金额` | `#amount > 1000` |
| `金额大于1,000` | `#amount > 1000` |
| `金额大于一千` | `#amount > 1000` |
| `amount > 500` | `#amount > 500` |
| `amount less than 100` | `#amount < 100` |
| `price lower than 50` | `#price < 50` |

Comparisons are accepted in a postfix form (`大于1000的金额`), with thousands
separators (`1,000`), and with Chinese numerals (`一千`, parsed by
`ChineseNumberParser`).

### Equality

| You write | You get |
|---|---|
| `数量等于5` | `#count == 5` |
| `订单状态是已发货` | `#订单状态 == '已发货'` |
| `订单状态不是已取消` | `#订单状态 != '已取消'` |
| `订单状态是否等于已发货` | `#订单状态 == '已发货'` |
| `订单状态是否为已发货` | `#订单状态 == '已发货'` |
| `开关不是true` | `#开关 == false` |

### Null and emptiness

| You write | You get |
|---|---|
| `备注为空` | `#remark == null` |
| `备注不为空` | `#remark != null` |
| `备注是否为空` | `#remark == null` |
| `备注不为空吗` | `#remark != null` |
| `remark is null` | `#remark == null` |
| `remark is not null` | `#remark != null` |

### Range

| You write | You get |
|---|---|
| `年龄在18到60之间` | `#age between {18, 60}` |
| `年龄是否在18到60之间` | `#age between {18, 60}` |
| `年龄在十八到六十之间` | `#age between {18, 60}` |
| `amount between 100 and 500` | `#amount between {100, 500}` |

### Strings and collections

| You write | You get |
|---|---|
| `订单备注包含加急` | `#订单备注.contains('加急')` |
| `订单号以ORD开头` | `#订单号.startsWith('ORD')` |
| `文件名以.pdf结尾` | `#name.endsWith('.pdf')` |
| `手机号匹配正则` | `#手机号 matches '正则'` |
| `标签列表中包含VIP` | `#标签列表.contains('VIP')` |
| `标签列表是否包含VIP` | `#标签列表.contains('VIP')` |
| `订单列表为空` | `#订单列表.isEmpty()` |
| `订单列表是否为空` | `#订单列表.isEmpty()` |
| `订单列表不为空` | `!#订单列表.isEmpty()` |
| `订单列表有数据` | `!#订单列表.isEmpty()` |
| `订单列表数量大于10` | `#订单列表.size() > 10` |
| `订单列表数量为10` | `#订单列表.size() == 10` |
| `订单列表数量不小于10` | `#订单列表.size() >= 10` |
| `items is empty` | `#items.isEmpty()` |
| `items is not empty` | `!#items.isEmpty()` |

### Logic, permissions and types

| You write | You get |
|---|---|
| `amount > 100 and status == done` | `(#amount > 100) and (#status == 'done')` |
| `VIP or amount > 1000` | `(VIP) or (amount > 1000)` |
| `用户是管理员` | `hasRole('管理员')` |
| `当前用户是否有管理员权限` | `hasRole('管理员')` |
| `订单是否已支付` | `#订单.已支付` |
| `是否已支付` | `#已支付` |
| `订单状态是已发货吗` | `#订单状态 == '已发货'` |
| `创建日期在2024-01-01之后` | `#创建日期 > T(java.time.LocalDate).parse('2024-01-01')` |
| `账号是否是Admin类型` | `#账号 instanceof T(Admin)` |
| `用户名或者匿名用户` | `#name ?: '匿名用户'` |

A leading conditional word (`如果`, `假如`, `假设`, `若`, `当`) is treated as a
discourse marker and stripped before matching. Sentence-final particles
(`吗`, `呢`, `吧`, `啊`, `呀`, `嘛`) and trailing punctuation are stripped from
values, so `订单状态是已发货吗` compares against `'已发货'`.

## Compound rules

A sentence that joins conditions is converted condition by condition, and the
result is refused if any condition cannot be converted — a rule is never answered
with only its first clause.

| You write | You get |
|---|---|
| `金额大于1000且金额小于5000` | `(#amount > 1000) and (#amount < 5000)` |
| `金额大于1000且金额小于5000且状态等于已发货` | `(#amount > 1000) and (#amount < 5000) and (#status == '已发货')` |
| `年龄大于18或年龄小于60` | `(#age > 18) or (#age < 60)` |
| `金额大于100和金额小于5000` | `(#amount > 100) and (#amount < 5000)` |
| `金额大于1000，订单状态是已发货` | `(#amount > 1000) and (#订单状态 == '已发货')` |
| `金额大于1000；订单状态是已发货` | `(#amount > 1000) and (#订单状态 == '已发货')` |
| `如果金额大于100并且订单状态是已发货` | `(#amount > 100) and (#订单状态 == '已发货')` |
| `amount > 1,000 and amount < 2,000` | `(#amount > 1000) and (#amount < 2000)` |
| `a or b and c` | `(a) or ((b) and (c))` |
| `a and b or c` | `((a) and (b)) or (c)` |

Accepted connectors are `且`, `并且`, `同时`, `而且`, `和`, the clause punctuation
`,` / `，` / `;` / `；`, `或`, `或者`, `要么`, and the English `and` / `or`.
`和` is only a conjunction outside a range: `价格在10和20之间` and
`between 100 and 500` keep it as the range separator, just as an `and` or comma
between two digits belongs to a number or a range rather than to a clause join.

Operator precedence is normalised the way SpEL binds it, with `and` tighter than
`or`: `a or b and c` becomes `(a) or ((b) and (c))`, and every operand is
parenthesised so the emitted rule does not depend on the reader knowing that
precedence. Logic inside parentheses cannot be regrouped at the top level and is
refused rather than returned with unbalanced brackets.

When a clause has no conversion you get an error naming it:

```ts
await engine.generate('金额大于1000且订单已确认', { offlineOnly: true });
// UnconvertibleClauseError: Cannot decompose '金额大于1000且订单已确认':
//   no conversion for '订单已确认'. Refusing to emit a partial rule.
```

## Field names

Field resolution is the one place the library has to guess, because it cannot know
your schema. It keeps a dictionary of common words:

| Chinese | Emitted | | Chinese | Emitted |
|---|---|---|---|---|
| 备注 | `remark` | | 标题 | `title` |
| 说明 / 描述 | `description` | | 地址 | `address` |
| 金额 | `amount` | | 邮箱 | `email` |
| 数量 / 个数 | `count` | | 手机 / 电话 | `phone` |
| 状态 | `status` | | 日期 | `date` |
| 类型 | `type` | | 时间 | `time` |
| 名称 / 用户名 / 文件名 | `name` | | 年龄 | `age` |
| 权限 | `role` | | 价格 | `price` |
| 标签 | `tags` | | 列表 | `list` |
| 数组 | `items` | | 文件 | `file` |
| 过期 | `expiryDate` | | 创建 | `createdAt` |
| 有效 | `valid` | | 活跃 / 激活 | `active` |

A word that is **not** in the dictionary is emitted verbatim — `姓名不为空` becomes
`#姓名 != null`. That is legal Spring, since `Character.isLetter` accepts any
Unicode letter, and it is the right answer when your schema names fields in
Chinese. It is still a guess, so it is reported:

```ts
const result = new PatternMatcher(BUILTIN_PATTERNS).match('姓名不为空');
result.spel;            // '#姓名 != null'
result.unmappedFields;  // ['姓名']
```

If you would rather fail than guess, ask for `strict`:

```ts
const strict = new PatternMatcher(BUILTIN_PATTERNS, { fieldPolicy: 'strict' });
strict.match('姓名不为空');  // throws UnmappedFieldError: No field mapping for '姓名'…
```

| Policy | Unknown word | Use when |
|---|---|---|
| `passthrough` (default) | emitted verbatim, listed in `unmappedFields` | your schema names fields in Chinese, or you check the names yourself |
| `strict` | raises `UnmappedFieldError` | you would rather fail than emit a name nothing resolves |

## Getting hard failures on unresolved references

Field resolution guesses; the validation pipeline does not. Give it a schema and a
reference that is not in it becomes an error:

```ts
const engine = new NL2SpelEngine();
const contextSchema = engine.extractContextSchema({ rootObject: { amount: 0, status: '' } });

await engine.generate('金额大于1000', { contextSchema });   // resolves against the schema
```

A reference is accepted when it names a declared variable, function, root object,
or a field of the root. Without a schema there is no way to tell a typo from a
legitimate runtime variable such as `#currentUser`, so nothing is rejected — that
is a deliberate choice, not a gap.

## Generation options

| Option | Default | Effect |
|---|---|---|
| `offlineOnly` | `false` | Stops after Pattern and Template, without network access |
| `preferredProvider` | — | Tries the named LLM provider before the registry order |
| `minConfidence` | `0.5` | Rejects an expression whose confidence is below the floor |
| `enableValidation` | `true` | Runs the validation gates on each layer's result |
| `enableSelfCorrection` | router config (`true`) | Runs the LLM self-correction loop when a schema is supplied |
| `language` | auto | Selects the `zh` or `en` prompt variant |
| `debug` | `false` | Attaches `debugInfo` (pattern, intent, template, provider, corrections) |
| `contextSchema` / `context` | — | Supplies a schema directly or extracts one from a plain object |
| `telemetry` | — | Per-call `requestId`, span/log `attributes` and metric `dimensions`; see [Extensions & telemetry](./extensions.md) |

For OpenTelemetry traces, metrics and logs over these contracts, see the
[Observability guide](./observability.md) and the optional
`@agentix-e/nl2spel-otel` package.

## Provider request options

Pass these to `provider.generate(prompt, options)` when calling a provider
directly (the engine's LLM layer does not expose them per call):

| Option | Default | Effect |
|---|---|---|
| `temperature` | `0.1` | Sampling temperature |
| `maxTokens` | `512` | Maximum output tokens |
| `topP` | `0.9` | Nucleus sampling |
| `stopSequences` | — | Stop sequences (OpenAI-compatible providers) |
| `model` | provider default | Model override for one request |
| `timeout` | `30000` ms | Per-attempt timeout; a hung request rejects with a timeout message |
| `maxRetries` | OpenAI `2`, WebLLM `0` | Retry count for transient failures |
| `retryDelayMs` | `1000` | Base delay between retries (linear backoff) |

The two providers follow the same contract, checked by
`providerContractChecks` in `@agentix-e/nl2spel`: retries cover transport errors,
408, 429 and 5xx responses on OpenAI-compatible endpoints and engine failures on
WebLLM (only when `maxRetries` is raised; local retries are off by default), while
permanent errors such as a 401 fail immediately. Error messages redact the
configured API key.

## Evaluating the generated expression

Generation is not evaluation. NL2SpEL returns SpEL source text; deciding whether
it is safe to evaluate is the caller's responsibility, and
`ValidationPipeline` is a syntax and reference check, not a sandbox. Treat a
generated expression as untrusted input: validate it against a schema, bound its
length, and evaluate it with `SimpleEvaluationContext` in read-only data-binding
mode — never with `StandardEvaluationContext`. The full checklist, including
AST allowlisting, evaluation limits and the Spring advisory identifiers, is in
[the security guide](./security.md).

## Known limitations

- **A verb phrase with no pattern is refused.** `订单已确认` has no pattern, so a
  sentence containing it fails rather than silently dropping it. Phrase it as a
  comparison (`订单状态等于已确认`) or a boolean field (`订单已确认` as a schema
  property) until a pattern covers it.
- **Offline mode never guesses.** If neither a pattern nor a fully filled template
  applies, `generate(..., { offlineOnly: true })` throws
  `Cannot generate expression offline` rather than returning an expression with
  unresolved slots.
