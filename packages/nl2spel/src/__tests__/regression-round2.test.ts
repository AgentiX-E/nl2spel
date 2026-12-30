import { describe, it, expect } from 'vitest';
import { SpelExpressionParser } from '@agentix-e/spel-ts';
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';

/**
 * Regression suite for the second hardening round. Each case pins a defect
 * found by probing the offline pipeline: patterns shadowing each other,
 * connectors silently dropping clauses, boolean negation degrading to a string
 * comparison, collection size falling back to string equality, and
 * parenthesised logic producing unbalanced output.
 */
const engine = new NL2SpelEngine();
const parser = new SpelExpressionParser();

const cases: Array<[string, string]> = [
  // Collection emptiness: `不为空` must not be read as `为空` with a field
  // ending in `不`.
  ['订单列表不为空', '!#订单列表.isEmpty()'],
  ['订单列表没有数据', '#订单列表.isEmpty()'],
  ['订单列表有数据', '!#订单列表.isEmpty()'],

  // Permission wording must win over the generic `contains` pattern, which
  // otherwise captures `用户拥` and `当前用户具` as fields.
  ['用户拥有管理员角色', "hasRole('管理员')"],
  ['当前用户具有admin权限', "hasRole('admin')"],

  // A `是否` question about a property is a property access, not an
  // `instanceof` check on a type called `否已支付`.
  ['订单是否已支付', '#订单.已支付'],
  ['订单是否是Admin', '#订单 instanceof T(Admin)'],

  // `和` is a conjunction outside a range; a Chinese comma or semicolon joins
  // conditions as well. Dropping the second condition is a partial answer.
  ['金额大于100和金额小于5000', '(#amount > 100) and (#amount < 5000)'],
  ['金额大于1000，订单状态是已发货', "(#amount > 1000) and (#订单状态 == '已发货')"],
  ['金额大于1000；订单状态是已发货', "(#amount > 1000) and (#订单状态 == '已发货')"],
  ['年龄在18和60之间', '#age between {18, 60}'],

  // Leading conditional words are discourse markers, not field names.
  ['如果金额大于100并且订单状态是已发货', "(#amount > 100) and (#订单状态 == '已发货')"],

  // Negated booleans keep boolean semantics instead of comparing to the
  // string 'true'.
  ['开关不是true', '#开关 == false'],
  ['开关不是false', '#开关 == true'],
  ['开关是true', '#开关 == true'],
  ['开关是false', '#开关 == false'],

  // Collection size with equality wording must emit `.size() == n`.
  ['订单列表数量为10', '#订单列表.size() == 10'],
  ['订单列表数量等于10', '#订单列表.size() == 10'],
  ['订单列表数量不小于10', '#订单列表.size() >= 10'],

  // Thousands separators are numeric separators, not clause delimiters.
  ['金额大于1,000', '#amount > 1000'],
  ['金额大于1,000,000', '#amount > 1000000'],

  // Chinese numerals already have a parser; comparison patterns must accept
  // them instead of refusing an ordinary sentence.
  ['金额大于一千', '#amount > 1000'],
  ['大于1000的金额', '#amount > 1000'],
  ['不低于100的金额', '#amount >= 100'],
  ['不超过500的金额', '#amount <= 500'],
  ['年龄在十八到六十之间', '#age between {18, 60}'],

  // Sentence-final particles are punctuation, not part of a value.
  ['订单状态是已发货吗', "#订单状态 == '已发货'"],
  ['订单状态是已发货呢？', "#订单状态 == '已发货'"],
  ['标签包含VIP吗', "#tags.contains('VIP')"],
  ['备注不为空吗', '#remark != null'],

  // Question forms for equality, permission, emptiness, membership and range.
  ['订单状态是否为已发货', "#订单状态 == '已发货'"],
  ['订单状态是否等于已发货', "#订单状态 == '已发货'"],
  ['账号是否为Admin类型', '#账号 instanceof T(Admin)'],
  ['当前用户是否有管理员权限', "hasRole('管理员')"],
  ['备注是否为空', '#remark == null'],
  ['订单列表是否为空', '#订单列表.isEmpty()'],
  ['标签列表是否包含VIP', "#标签列表.contains('VIP')"],
  ['年龄是否在18到60之间', '#age between {18, 60}'],

  // English collection emptiness must not be shadowed by the null patterns.
  ['items is empty', '#items.isEmpty()'],
  ['items is not empty', '!#items.isEmpty()'],

  // Trailing clause punctuation is not an empty second clause.
  ['订单金额大于1000,', '#订单金额 > 1000'],
  ['订单金额大于1000；', '#订单金额 > 1000'],
];

describe('regression round 2 — offline pipeline', () => {
  for (const [input, expected] of cases) {
    it(`converts ${JSON.stringify(input)}`, async () => {
      const result = await engine.generate(input, { offlineOnly: true });
      expect(result.expression).toBe(expected);
      expect(() => parser.parseExpression(result.expression)).not.toThrow();
    });
  }

  it('groups `a or b and c` with and binding tighter than or', async () => {
    const result = await engine.generate('a or b and c', { offlineOnly: true });
    expect(result.expression).toBe('(a) or ((b) and (c))');
  });

  it('groups `a and b or c` with and binding tighter than or', async () => {
    const result = await engine.generate('a and b or c', { offlineOnly: true });
    expect(result.expression).toBe('((a) and (b)) or (c)');
  });

  it('refuses parenthesised logic rather than emitting unbalanced output', async () => {
    // The logical patterns match inside the parentheses and would emit
    // `(a) and (b))`. There is no top-level connector to regroup, so the
    // engine must refuse instead of returning an unparseable expression.
    await expect(engine.generate('!(a and b)', { offlineOnly: true })).rejects.toThrow();
  });

  it('does not treat a comma inside a number as a clause separator', async () => {
    const result = await engine.generate('amount > 1,000 and amount < 2,000', {
      offlineOnly: true,
    });
    expect(result.expression).toBe('(#amount > 1000) and (#amount < 2000)');
  });

  it('still refuses a compound sentence with an unconvertible clause', async () => {
    await expect(
      engine.generate('金额大于1000并且今天天气不错', { offlineOnly: true }),
    ).rejects.toThrow(/Cannot decompose/);
  });
});
