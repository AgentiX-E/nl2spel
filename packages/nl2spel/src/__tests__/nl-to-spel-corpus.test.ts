import { describe, it, expect } from 'vitest';
import { SpelExpressionParser } from '@agentix-e/spel-ts';
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';
import { UnconvertibleClauseError } from '../pattern/clause-splitter.js';

/**
 * End-to-end corpus: the expression a caller actually receives for a natural
 * language rule.
 *
 * This complements `builtin-patterns.contract.test.ts`. That suite asserts each
 * pattern reproduces its own declared examples in isolation; this one asserts the
 * result of the whole offline pipeline, where pattern priorities and clause
 * decomposition decide what wins. The two can disagree — a pattern can satisfy
 * its isolated contract and still never be reached end-to-end — so both are
 * needed.
 *
 * The first table mirrors `docs/user-guide.md` row for row, which is what makes
 * the guide's claim that the table is asserted by the test suite true.
 */

const parser = new SpelExpressionParser();

describe('NL to SpEL corpus', () => {
  const engine = new NL2SpelEngine();

  /** One entry per row of `docs/user-guide.md` → "Verified phrasings". */
  const guideRows: Array<[string, string]> = [
    // Comparison
    ['订单金额大于1000', '#订单金额 > 1000'],
    ['金额不小于100', '#amount >= 100'],
    ['订单金额小于500', '#订单金额 < 500'],
    ['金额不超过500', '#amount <= 500'],
    ['amount > 500', '#amount > 500'],
    ['amount less than 100', '#amount < 100'],
    ['price lower than 50', '#price < 50'],
    ['大于1000的金额', '#amount > 1000'],
    ['金额大于1,000', '#amount > 1000'],
    ['金额大于一千', '#amount > 1000'],
    // Equality
    ['数量等于5', '#count == 5'],
    ['订单状态是已发货', "#订单状态 == '已发货'"],
    ['订单状态不是已取消', "#订单状态 != '已取消'"],
    ['订单状态是否等于已发货', "#订单状态 == '已发货'"],
    ['订单状态是否为已发货', "#订单状态 == '已发货'"],
    ['开关不是true', '#开关 == false'],
    // Null and emptiness
    ['备注为空', '#remark == null'],
    ['备注不为空', '#remark != null'],
    ['备注是否为空', '#remark == null'],
    ['备注不为空吗', '#remark != null'],
    ['remark is null', '#remark == null'],
    ['remark is not null', '#remark != null'],
    // Range
    ['年龄在18到60之间', '#age between {18, 60}'],
    ['年龄是否在18到60之间', '#age between {18, 60}'],
    ['年龄在十八到六十之间', '#age between {18, 60}'],
    ['amount between 100 and 500', '#amount between {100, 500}'],
    // Strings and collections
    ['订单备注包含加急', "#订单备注.contains('加急')"],
    ['订单号以ORD开头', "#订单号.startsWith('ORD')"],
    ['文件名以.pdf结尾', "#name.endsWith('.pdf')"],
    ['手机号匹配正则', "#手机号 matches '正则'"],
    ['标签列表中包含VIP', "#标签列表.contains('VIP')"],
    ['标签列表是否包含VIP', "#标签列表.contains('VIP')"],
    ['订单列表为空', '#订单列表.isEmpty()'],
    ['订单列表是否为空', '#订单列表.isEmpty()'],
    ['订单列表不为空', '!#订单列表.isEmpty()'],
    ['订单列表有数据', '!#订单列表.isEmpty()'],
    ['订单列表数量大于10', '#订单列表.size() > 10'],
    ['订单列表数量为10', '#订单列表.size() == 10'],
    ['订单列表数量不小于10', '#订单列表.size() >= 10'],
    ['items is empty', '#items.isEmpty()'],
    ['items is not empty', '!#items.isEmpty()'],
    // Logic, permissions and types
    ['amount > 100 and status == done', "(#amount > 100) and (#status == 'done')"],
    ['VIP or amount > 1000', '(VIP) or (amount > 1000)'],
    ['用户是管理员', "hasRole('管理员')"],
    ['当前用户是否有管理员权限', "hasRole('管理员')"],
    ['订单是否已支付', '#订单.已支付'],
    ['是否已支付', '#已支付'],
    ['订单状态是已发货吗', "#订单状态 == '已发货'"],
    ['创建日期在2024-01-01之后', "#创建日期 > T(java.time.LocalDate).parse('2024-01-01')"],
    ['账号是否是Admin类型', '#账号 instanceof T(Admin)'],
    ['用户名或者匿名用户', "#name ?: '匿名用户'"],
  ];

  /** One entry per row of `docs/user-guide.md` → "Compound rules". */
  const compoundRows: Array<[string, string]> = [
    ['金额大于1000且金额小于5000', '(#amount > 1000) and (#amount < 5000)'],
    [
      '金额大于1000且金额小于5000且状态等于已发货',
      "(#amount > 1000) and (#amount < 5000) and (#status == '已发货')",
    ],
    ['年龄大于18或年龄小于60', '(#age > 18) or (#age < 60)'],
    ['金额大于100和金额小于5000', '(#amount > 100) and (#amount < 5000)'],
    ['金额大于1000，订单状态是已发货', "(#amount > 1000) and (#订单状态 == '已发货')"],
    ['金额大于1000；订单状态是已发货', "(#amount > 1000) and (#订单状态 == '已发货')"],
    ['如果金额大于100并且订单状态是已发货', "(#amount > 100) and (#订单状态 == '已发货')"],
    ['amount > 1,000 and amount < 2,000', '(#amount > 1000) and (#amount < 2000)'],
    ['a or b and c', '(a) or ((b) and (c))'],
    ['a and b or c', '((a) and (b)) or (c)'],
  ];

  const rows = [...guideRows, ...compoundRows];

  for (const [nl, expected] of rows) {
    it(`converts ${JSON.stringify(nl)}`, async () => {
      const result = await engine.generate(nl, { offlineOnly: true });
      expect(result.expression).toBe(expected);
      expect(result.strategy).toBe('pattern');
    });
  }

  for (const [nl, expected] of rows) {
    it(`emits parseable SpEL for ${JSON.stringify(nl)}`, async () => {
      const result = await engine.generate(nl, { offlineOnly: true });
      expect(result.expression).toBe(expected);
      // `@agentix-e/spel-ts` accepts Unicode identifiers, so every row —
      // including the Chinese field names — is held to the parser.
      expect(() => parser.parseExpression(result.expression)).not.toThrow();
    });
  }

  describe('accepted connectors', () => {
    const connectors = [
      ['金额大于100且金额小于5000', '(#amount > 100) and (#amount < 5000)'],
      ['金额大于100并且金额小于5000', '(#amount > 100) and (#amount < 5000)'],
      ['金额大于100同时金额小于5000', '(#amount > 100) and (#amount < 5000)'],
      ['金额大于100而且金额小于5000', '(#amount > 100) and (#amount < 5000)'],
      ['金额大于100或金额小于50', '(#amount > 100) or (#amount < 50)'],
      ['金额大于100或者金额小于50', '(#amount > 100) or (#amount < 50)'],
      ['金额大于100要么金额小于50', '(#amount > 100) or (#amount < 50)'],
      ['amount > 100 and amount < 5000', '(#amount > 100) and (#amount < 5000)'],
      ['amount > 100 or amount < 50', '(#amount > 100) or (#amount < 50)'],
    ];

    for (const [nl, expected] of connectors) {
      it(`converts with connector in ${JSON.stringify(nl)}`, async () => {
        const result = await engine.generate(nl, { offlineOnly: true });
        expect(result.expression).toBe(expected);
      });
    }
  });

  describe('compound sentences', () => {
    it('converts a sentence whose clauses are all convertible', async () => {
      const result = await engine.generate('金额大于1000且金额小于5000', { offlineOnly: true });
      expect(result.expression).toBe('(#amount > 1000) and (#amount < 5000)');
    });

    it('converts an English compound sentence', async () => {
      const result = await engine.generate('amount > 1000 and amount < 5000', {
        offlineOnly: true,
      });
      expect(result.expression).toBe('(#amount > 1000) and (#amount < 5000)');
    });

    it('prefers a logic pattern over decomposition', async () => {
      // Decomposing `a and b` would yield the clauses `a` and `b`, neither of
      // which any pattern converts, so the sentence would be refused. The logic
      // pattern expresses it in one expression and must win.
      const result = await engine.generate('a and b', { offlineOnly: true });
      expect(result.expression).toBe('(a) and (b)');
    });

    it('prefers an elvis pattern over decomposition', async () => {
      // `用户名或者匿名用户` contains the connector 或者, but it is a default
      // value (`name ?: '匿名用户'`), not a disjunction between two clauses.
      const result = await engine.generate('用户名或者匿名用户', { offlineOnly: true });
      expect(result.expression).toBe("#name ?: '匿名用户'");
    });
  });

  describe('refusal', () => {
    const refused = ['金额大于1000且订单已确认', '金额大于100且已确认'];

    for (const nl of refused) {
      it(`refuses ${JSON.stringify(nl)} rather than dropping a clause`, async () => {
        // Each of these used to return `#amount > 1000` / `#amount > 100`. The
        // comparison pattern matched the prefix and the conjunction was silently
        // discarded, so the caller received a weaker rule than they asked for.
        await expect(engine.generate(nl, { offlineOnly: true })).rejects.toThrow(
          UnconvertibleClauseError,
        );
      });
    }

    it('names the clause it could not convert', async () => {
      let caught: unknown;
      try {
        await engine.generate('金额大于1000且订单已确认', { offlineOnly: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(UnconvertibleClauseError);
      expect((caught as UnconvertibleClauseError).unconvertible).toEqual(['订单已确认']);
    });
  });

  describe('range expressions are not mistaken for conjunctions', () => {
    it('does not split the `and` of a between range', async () => {
      const result = await engine.generate('amount between 100 and 500', { offlineOnly: true });
      expect(result.expression).toBe('#amount between {100, 500}');
    });

    it('does not split the 和 of a Chinese range', async () => {
      const result = await engine.generate('价格在10和20之间', { offlineOnly: true });
      expect(result.expression).toBe('#price between {10, 20}');
    });
  });
});
