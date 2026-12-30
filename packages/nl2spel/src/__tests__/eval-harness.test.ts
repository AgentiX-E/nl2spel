import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';
import {
  parseCorpus,
  parseJsonDocument,
  parsePerturbations,
  CorpusValidationError,
  EVAL_CATEGORIES,
  PERTURBATION_KINDS,
  REFUSAL_TYPES,
} from '../eval/corpus.js';
import {
  compareSemantics,
  evaluateExpression,
  isParseable,
  semanticEqual,
} from '../eval/oracle.js';
import {
  classifyRefusal,
  evaluateCase,
  evaluateSuite,
  normalizeExpression,
} from '../eval/runner.js';
import {
  buildReport,
  compareToBaseline,
  createBaseline,
  formatRegressions,
  formatReport,
  summarizeResults,
  type BaselineSnapshot,
} from '../eval/metrics.js';
import { runEvaluationCli, parseCliArgs } from '../eval/cli.js';
import type { EvalCase, EvalResult } from '../eval/types.js';

const baseCase = (overrides: Partial<EvalCase> = {}): EvalCase => ({
  id: 'case-1',
  category: 'comparison',
  input: '金额大于1000',
  expected: '#amount > 1000',
  expectRefusal: false,
  ...overrides,
});

const baseResult = (overrides: Partial<EvalResult> = {}): EvalResult => ({
  id: 'r1',
  category: 'comparison',
  input: '金额大于1000',
  expectRefusal: false,
  refused: false,
  expected: '#amount > 1000',
  expression: '#amount > 1000',
  parseValid: true,
  exact: true,
  semantic: { eligible: false, matched: false },
  correct: true,
  latencyMs: 1,
  ...overrides,
});

describe('eval oracle', () => {
  it('identifies parseable expressions', () => {
    expect(isParseable('#amount > 1')).toBe(true);
    expect(isParseable('')).toBe(false);
    expect(isParseable('   ')).toBe(false);
    expect(isParseable('(((')).toBe(false);
  });

  it('evaluates variables, bare root properties and collection helpers', () => {
    expect(evaluateExpression('#amount > 100', { variables: { amount: 150 } })).toBe(true);
    expect(evaluateExpression('amount > 100', { variables: { amount: 50 } })).toBe(false);
    expect(
      evaluateExpression("#tags.contains('VIP')", { variables: { tags: ['VIP', 'new'] } }),
    ).toBe(true);
    expect(evaluateExpression('#items.isEmpty()', { variables: { items: [] } })).toBe(true);
    expect(evaluateExpression('#items.size() > 1', { variables: { items: [1, 2] } })).toBe(true);
    expect(
      evaluateExpression('#order.items.size()', { variables: { order: { items: [1, 2, 3] } } }),
    ).toBe(3);
    expect(evaluateExpression('#created != null', { variables: { created: new Date(0) } })).toBe(
      true,
    );
    expect(() => evaluateExpression('(((')).toThrow(/not parseable/);
  });

  it('exposes role and permission root methods', () => {
    expect(evaluateExpression("hasRole('admin')", { roles: ['admin'] })).toBe(true);
    expect(evaluateExpression("hasRole('admin')", {})).toBe(false);
    expect(evaluateExpression("hasRole('admin')", { roles: ['user'] })).toBe(false);
    expect(evaluateExpression("hasPermission('delete')", {})).toBe(false);
    expect(evaluateExpression("hasPermission('delete')", { permissions: ['delete'] })).toBe(true);
  });

  it('compares values deeply', () => {
    expect(semanticEqual(1, 1)).toBe(true);
    expect(semanticEqual(NaN, NaN)).toBe(true);
    expect(semanticEqual(null, null)).toBe(true);
    expect(semanticEqual(null, 1)).toBe(false);
    expect(semanticEqual(1, '1')).toBe(false);
    expect(semanticEqual([1, 2], [1, 2])).toBe(true);
    expect(semanticEqual([1], [2])).toBe(false);
    expect(semanticEqual([1], 1)).toBe(false);
    expect(semanticEqual(1, [1])).toBe(false);
    expect(semanticEqual([1, 2], [1])).toBe(false);
    expect(semanticEqual([1], { 0: 1 })).toBe(false);
    expect(semanticEqual({ 0: 1 }, [1])).toBe(false);
    const first = new Date(0);
    expect(semanticEqual(first, new Date(0))).toBe(true);
    expect(semanticEqual(first, new Date(1))).toBe(false);
    expect(semanticEqual(first, {})).toBe(false);
    expect(semanticEqual({}, first)).toBe(false);
    expect(semanticEqual({ a: 1, b: 2 }, { b: 2, a: 1 })).toBe(true);
    expect(semanticEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(semanticEqual({ a: 1 }, { b: 1 })).toBe(false);
  });

  it('reports semantic outcomes and evaluation errors', () => {
    expect(
      compareSemantics('#amount > 100', '#amount > 100', { variables: { amount: 150 } }),
    ).toEqual({
      matched: true,
    });
    expect(
      compareSemantics('#amount > 100', '#amount > 200', { variables: { amount: 150 } }),
    ).toEqual({
      matched: false,
      detail: 'evaluated to true, expected false',
    });
    const generatedFailure = compareSemantics('#missing > 1', 'true', {});
    expect(generatedFailure.matched).toBe(false);
    expect(generatedFailure.detail).toMatch(/^generated evaluation failed:/);
    const referenceFailure = compareSemantics('true', '#missing > 1', {});
    expect(referenceFailure.matched).toBe(false);
    expect(referenceFailure.detail).toMatch(/^reference evaluation failed:/);
    const bigint = compareSemantics('9007199254740993L', '1', {});
    expect(bigint.matched).toBe(false);
    expect(bigint.detail).toContain('9007199254740993');
    const nestedBigint = compareSemantics('#value', '1', {
      variables: { value: { a: 9007199254740993n } },
    });
    expect(nestedBigint.matched).toBe(false);
    expect(nestedBigint.detail).toContain('[object Object]');
    const undefinedValue = compareSemantics('#value', '1', {
      variables: { value: undefined },
    });
    expect(undefinedValue.matched).toBe(false);
    expect(undefinedValue.detail).toContain('undefined');
  });
});

describe('eval corpus validation', () => {
  it('accepts valid cases and preserves optional fields', () => {
    const parsed = parseCorpus([
      {
        id: 'a',
        category: 'comparison',
        input: '金额大于1',
        expected: '#amount > 1',
        referenceExpression: '#amount > 1',
        expectRefusal: false,
        fixtures: [
          { variables: { amount: 2 }, roles: ['admin'], permissions: ['read'] },
          { roles: ['user'] },
          { permissions: ['write'] },
        ],
        tags: ['basic'],
        notes: 'note',
      },
      {
        id: 'b',
        category: 'ambiguous',
        input: '大于1',
        expectRefusal: true,
        refusalType: 'offline-unmatched',
      },
      {
        id: 'c',
        category: 'ambiguous',
        input: '大于2',
        expectRefusal: true,
        tags: ['refusal'],
        notes: 'refusal note',
      },
      {
        id: 'd',
        category: 'comparison',
        input: '金额大于2',
        expected: '#amount > 2',
      },
    ]);
    expect(EVAL_CATEGORIES).toContain(parsed[0]!.category);
    expect(PERTURBATION_KINDS).toContain('whitespace');
    expect(REFUSAL_TYPES).toContain('other');
    expect(parsed[0]).toMatchObject({
      id: 'a',
      expectRefusal: false,
      referenceExpression: '#amount > 1',
      tags: ['basic'],
      notes: 'note',
    });
    expect(parsed[0]!.fixtures).toHaveLength(3);
    expect(parsed[1]).toMatchObject({
      id: 'b',
      expectRefusal: true,
      refusalType: 'offline-unmatched',
    });
    expect(parsed[2]!.refusalType).toBeUndefined();
    expect(parsed[2]!.tags).toEqual(['refusal']);
    expect(parsed[2]!.notes).toBe('refusal note');
    expect(parsed[3]!.fixtures).toBeUndefined();
  });

  const invalidCorpusCases: Array<[string, unknown, RegExp]> = [
    ['non-array', null, /expected an array/],
    ['empty', [], /at least one case/],
    ['non-object entry', [42], /expected an object/],
    [
      'unknown field',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x > 1', extra: true }],
      /unknown field 'extra'/,
    ],
    [
      'missing id',
      [{ category: 'comparison', input: 'x', expected: '#x > 1' }],
      /id: expected a string/,
    ],
    [
      'empty id',
      [{ id: '  ', category: 'comparison', input: 'x', expected: '#x > 1' }],
      /must not be empty/,
    ],
    [
      'duplicate id',
      [
        { id: 'a', category: 'comparison', input: 'x', expected: '#x > 1' },
        { id: 'a', category: 'comparison', input: 'y', expected: '#y > 1' },
      ],
      /duplicate id 'a'/,
    ],
    [
      'missing category',
      [{ id: 'a', input: 'x', expected: '#x > 1' }],
      /category: expected a string/,
    ],
    [
      'unknown category',
      [{ id: 'a', category: 'nope', input: 'x', expected: '#x > 1' }],
      /unknown category 'nope'/,
    ],
    [
      'missing input',
      [{ id: 'a', category: 'comparison', expected: '#x > 1' }],
      /input: expected a string/,
    ],
    [
      'non-boolean expectRefusal',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x > 1', expectRefusal: 'yes' }],
      /expected a boolean/,
    ],
    [
      'non-array tags',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x > 1', tags: 'tag' }],
      /tags: expected an array of strings/,
    ],
    [
      'non-string tag',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x > 1', tags: [1] }],
      /tags\[0\]: expected a string/,
    ],
    [
      'non-string notes',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x > 1', notes: 1 }],
      /notes: expected a string/,
    ],
    [
      'refusal with expected',
      [{ id: 'a', category: 'ambiguous', input: 'x', expectRefusal: true, expected: '#x' }],
      /must not declare an expected expression/,
    ],
    [
      'refusal with referenceExpression',
      [
        {
          id: 'a',
          category: 'ambiguous',
          input: 'x',
          expectRefusal: true,
          referenceExpression: '#x',
        },
      ],
      /must not declare an expected expression/,
    ],
    [
      'refusal with fixtures',
      [
        {
          id: 'a',
          category: 'ambiguous',
          input: 'x',
          expectRefusal: true,
          fixtures: [{ roles: ['admin'] }],
        },
      ],
      /must not declare fixtures/,
    ],
    [
      'non-string refusalType',
      [{ id: 'a', category: 'ambiguous', input: 'x', expectRefusal: true, refusalType: 1 }],
      /refusalType: expected a string/,
    ],
    [
      'unknown refusalType',
      [{ id: 'a', category: 'ambiguous', input: 'x', expectRefusal: true, refusalType: 'nope' }],
      /unknown refusal type 'nope'/,
    ],
    [
      'answer with refusalType',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x > 1',
          refusalType: 'offline-unmatched',
        },
      ],
      /only valid when expectRefusal is true/,
    ],
    [
      'answer without expected',
      [{ id: 'a', category: 'comparison', input: 'x' }],
      /must declare expected/,
    ],
    [
      'answer with empty expected',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '  ' }],
      /must not be empty/,
    ],
    [
      'answer with unparseable expected',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '(((' }],
      /valid SpEL/,
    ],
    [
      'empty referenceExpression',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', referenceExpression: '' }],
      /must not be empty/,
    ],
    [
      'unparseable referenceExpression',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x',
          referenceExpression: '(((',
        },
      ],
      /valid SpEL/,
    ],
    [
      'fixtures not an array',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', fixtures: {} }],
      /non-empty array of fixtures/,
    ],
    [
      'empty fixtures',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', fixtures: [] }],
      /non-empty array of fixtures/,
    ],
    [
      'fixture non-object',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', fixtures: [1] }],
      /expected an object/,
    ],
    [
      'fixture unknown key',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', fixtures: [{ nope: 1 }] }],
      /unknown field 'nope'/,
    ],
    [
      'fixture with no bindings',
      [{ id: 'a', category: 'comparison', input: 'x', expected: '#x', fixtures: [{}] }],
      /at least one of variables, roles or permissions/,
    ],
    [
      'fixture variables not object',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x',
          fixtures: [{ variables: [] }],
        },
      ],
      /variables: expected an object/,
    ],
    [
      'fixture roles not array',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x',
          fixtures: [{ roles: 'admin' }],
        },
      ],
      /roles: expected an array of strings/,
    ],
    [
      'fixture role non-string',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x',
          fixtures: [{ roles: [1] }],
        },
      ],
      /roles\[0\]: expected a string/,
    ],
    [
      'fixture permissions not array',
      [
        {
          id: 'a',
          category: 'comparison',
          input: 'x',
          expected: '#x',
          fixtures: [{ permissions: 'read' }],
        },
      ],
      /permissions: expected an array of strings/,
    ],
  ];

  for (const [name, raw, pattern] of invalidCorpusCases) {
    it(`rejects ${name}`, () => {
      expect(() => parseCorpus(raw)).toThrow(CorpusValidationError);
      expect(() => parseCorpus(raw)).toThrow(pattern);
    });
  }

  it('parses JSON documents and reports invalid JSON', () => {
    expect(parseJsonDocument('{"a":1}', 'test')).toEqual({ a: 1 });
    expect(() => parseJsonDocument('{bad', 'test.json')).toThrow(/test\.json: invalid JSON/);
  });

  it('resolves perturbations against source cases', () => {
    const corpus = parseCorpus([
      {
        id: 'src',
        category: 'comparison',
        input: '金额大于1000',
        expected: '#amount > 1000',
        fixtures: [{ variables: { amount: 1500 } }],
        tags: ['source'],
        notes: 'source note',
      },
    ]);
    const resolved = parsePerturbations(
      [{ id: 'p1', sourceId: 'src', kind: 'whitespace', input: ' 金额大于1000 ' }],
      corpus,
    );
    expect(resolved[0]).toMatchObject({
      id: 'p1',
      sourceId: 'src',
      kind: 'whitespace',
      input: ' 金额大于1000 ',
      category: 'comparison',
      expected: '#amount > 1000',
      expectRefusal: false,
      tags: ['source'],
      notes: 'source note',
    });
    expect(resolved[0]!.fixtures).toHaveLength(1);
  });

  const invalidPerturbations: Array<[string, unknown, RegExp]> = [
    ['non-array', null, /expected an array/],
    ['empty', [], /at least one case/],
    ['non-object entry', [1], /expected an object/],
    [
      'unknown field',
      [{ id: 'p', sourceId: 'src', kind: 'whitespace', input: 'x', extra: 1 }],
      /unknown field 'extra'/,
    ],
    ['missing id', [{ sourceId: 'src', kind: 'whitespace', input: 'x' }], /id: expected a string/],
    [
      'duplicate id',
      [
        { id: 'p', sourceId: 'src', kind: 'whitespace', input: 'x' },
        { id: 'p', sourceId: 'src', kind: 'whitespace', input: 'y' },
      ],
      /duplicate id 'p'/,
    ],
    [
      'id colliding with corpus',
      [{ id: 'src', sourceId: 'src', kind: 'whitespace', input: 'x' }],
      /duplicate id 'src'/,
    ],
    [
      'missing sourceId',
      [{ id: 'p', kind: 'whitespace', input: 'x' }],
      /sourceId: expected a string/,
    ],
    [
      'unknown sourceId',
      [{ id: 'p', sourceId: 'nope', kind: 'whitespace', input: 'x' }],
      /unknown source case 'nope'/,
    ],
    [
      'non-string kind',
      [{ id: 'p', sourceId: 'src', kind: 1, input: 'x' }],
      /kind: expected a string/,
    ],
    [
      'unknown kind',
      [{ id: 'p', sourceId: 'src', kind: 'shout', input: 'x' }],
      /unknown perturbation kind 'shout'/,
    ],
    [
      'non-string input',
      [{ id: 'p', sourceId: 'src', kind: 'whitespace', input: 1 }],
      /input: expected a string/,
    ],
    [
      'unchanged input',
      [{ id: 'p', sourceId: 'src', kind: 'whitespace', input: '金额大于1000' }],
      /must change the source input/,
    ],
  ];

  for (const [name, raw, pattern] of invalidPerturbations) {
    it(`rejects perturbation ${name}`, () => {
      const corpus = parseCorpus([
        { id: 'src', category: 'comparison', input: '金额大于1000', expected: '#amount > 1000' },
      ]);
      expect(() => parsePerturbations(raw, corpus)).toThrow(CorpusValidationError);
      expect(() => parsePerturbations(raw, corpus)).toThrow(pattern);
    });
  }
});

describe('eval runner', () => {
  it('normalizes whitespace for exact comparison', () => {
    expect(normalizeExpression('  #amount   >  1000 ')).toBe('#amount > 1000');
  });

  it('classifies refusal errors', () => {
    const unconvertible = new Error('Cannot decompose');
    unconvertible.name = 'UnconvertibleClauseError';
    expect(classifyRefusal(unconvertible)).toBe('unconvertible-clause');
    expect(classifyRefusal(new Error('Cannot generate expression offline: no match'))).toBe(
      'offline-unmatched',
    );
    expect(
      classifyRefusal(new Error('Generated expression confidence 0.1 is below the minimum 0.5.')),
    ).toBe('confidence-below-minimum');
    expect(classifyRefusal(new Error('something else'))).toBe('other');
  });

  it('evaluates exact, semantically equivalent and wrong answers', async () => {
    const engine = new NL2SpelEngine();
    const exact = await evaluateCase(
      engine,
      baseCase({
        input: '金额大于1000',
        expected: '#amount > 1000',
        fixtures: [{ variables: { amount: 1500 } }],
      }),
    );
    expect(exact).toMatchObject({
      refused: false,
      parseValid: true,
      exact: true,
      correct: true,
      semantic: { eligible: true, matched: true },
    });
    expect(exact.detail).toBeUndefined();

    const semanticMismatch = await evaluateCase(
      engine,
      baseCase({
        input: '金额大于1000',
        expected: '#amount > 1000',
        referenceExpression: '#amount >= 1000',
        fixtures: [{ variables: { amount: 1000 } }],
      }),
    );
    expect(semanticMismatch.exact).toBe(true);
    expect(semanticMismatch.semantic).toEqual({
      eligible: true,
      matched: false,
      detail: 'evaluated to false, expected true',
    });
    expect(semanticMismatch.correct).toBe(false);
    expect(semanticMismatch.detail).toBe('evaluated to false, expected true');

    const semanticOnly = await evaluateCase(
      engine,
      baseCase({
        input: '金额大于1000',
        expected: '#amount > 1001',
        referenceExpression: '#amount > 1000',
        fixtures: [{ variables: { amount: 1500 } }],
      }),
    );
    expect(semanticOnly.exact).toBe(false);
    expect(semanticOnly.semantic.matched).toBe(true);
    expect(semanticOnly.correct).toBe(true);
    expect(semanticOnly.detail).toBeUndefined();

    const inexact = await evaluateCase(
      engine,
      baseCase({ input: '金额大于1000', expected: '#different' }),
    );
    const missingExpected = await evaluateCase(
      engine,
      baseCase({ input: '金额大于1000', expected: undefined }),
    );
    expect(missingExpected.exact).toBe(false);
    expect(missingExpected.correct).toBe(false);
    expect(inexact.exact).toBe(false);
    expect(inexact.semantic).toEqual({ eligible: false, matched: true });
    expect(inexact.correct).toBe(false);
    expect(inexact.detail).toMatch(/expected "#different"/);

    const unexpectedRefusal = await evaluateCase(
      engine,
      baseCase({ input: '今天天气不错', expected: '#x' }),
    );
    expect(unexpectedRefusal.refused).toBe(true);
    expect(unexpectedRefusal.refusalType).toBe('offline-unmatched');
    expect(unexpectedRefusal.correct).toBe(false);
    expect(unexpectedRefusal.detail).toMatch(/^unexpected refusal:/);
  });

  it('scores refusal cases, including wrong refusal classes and over-answers', async () => {
    const engine = new NL2SpelEngine();
    const matched = await evaluateCase(
      engine,
      baseCase({
        id: 'ref-ok',
        input: '金额大于1000且',
        expected: undefined,
        expectRefusal: true,
        refusalType: 'unconvertible-clause',
      }),
    );
    expect(matched).toMatchObject({
      refused: true,
      refusalType: 'unconvertible-clause',
      correct: true,
    });
    expect(matched.parseValid).toBe(false);

    const wrongClass = await evaluateCase(
      engine,
      baseCase({
        id: 'ref-wrong',
        input: '金额大于1000且',
        expected: undefined,
        expectRefusal: true,
        refusalType: 'offline-unmatched',
      }),
    );
    expect(wrongClass.correct).toBe(false);
    expect(wrongClass.detail).toContain('expected refusal offline-unmatched');

    const unspecifiedClass = await evaluateCase(
      engine,
      baseCase({
        id: 'ref-any',
        input: '大于1000',
        expected: undefined,
        expectRefusal: true,
      }),
    );
    expect(unspecifiedClass.correct).toBe(true);

    const overAnswer = await evaluateCase(
      engine,
      baseCase({
        id: 'ref-over',
        input: '订单金额大于1000',
        expected: undefined,
        expectRefusal: true,
      }),
    );
    expect(overAnswer.refused).toBe(false);
    expect(overAnswer.parseValid).toBe(true);
    expect(overAnswer.correct).toBe(false);
    expect(overAnswer.detail).toMatch(/expected refusal, but answered/);
  });

  it('flags unparseable answers and non-Error throws', async () => {
    const unparseable = {
      generate: async () => ({
        expression: '(((',
        strategy: 'pattern',
        confidence: 1,
        latencyMs: 0,
      }),
    } as unknown as NL2SpelEngine;
    const unparseableResult = await evaluateCase(
      unparseable,
      baseCase({ id: 'bad-parse', input: 'x', expected: '#x > 1' }),
    );
    expect(unparseableResult.parseValid).toBe(false);
    expect(unparseableResult.correct).toBe(false);
    expect(unparseableResult.detail).toMatch(/not parseable/);

    const badOverAnswer = await evaluateCase(
      unparseable,
      baseCase({
        id: 'bad-refusal-answer',
        input: 'x',
        expected: undefined,
        expectRefusal: true,
      }),
    );
    expect(badOverAnswer.refused).toBe(false);
    expect(badOverAnswer.parseValid).toBe(false);
    expect(badOverAnswer.correct).toBe(false);

    const stringThrower = {
      generate: async () => {
        throw 'boom';
      },
    } as unknown as NL2SpelEngine;
    const stringThrow = await evaluateCase(
      stringThrower,
      baseCase({
        id: 'string-throw',
        input: 'x',
        expected: undefined,
        expectRefusal: true,
        refusalType: 'other',
      }),
    );
    expect(stringThrow.refused).toBe(true);
    expect(stringThrow.refusalType).toBe('other');
    expect(stringThrow.correct).toBe(true);
  });

  it('evaluates suites with a default or shared engine', async () => {
    const cases = [baseCase({ id: 's1' }), baseCase({ id: 's2', input: '今天天气不错' })];
    const results = await evaluateSuite(cases);
    expect(results.map((result) => result.id)).toEqual(['s1', 's2']);
    const explicit = await evaluateSuite(cases, new NL2SpelEngine());
    expect(explicit).toHaveLength(2);
  });
});

describe('eval metrics and baseline', () => {
  it('summarizes empty results without rates', () => {
    const summary = summarizeResults([]);
    expect(summary).toMatchObject({
      total: 0,
      exactRate: null,
      semanticRate: null,
      refusalRecall: null,
      falseAnswerRate: null,
      selectiveAccuracy: null,
      coverage: null,
      p50LatencyMs: 0,
      p95LatencyMs: 0,
    });
  });

  it('counts wrong-class refusals without marking them answered', () => {
    const summary = summarizeResults([
      baseResult({
        id: 'wrong-class',
        expectRefusal: true,
        refused: true,
        expected: undefined,
        expression: undefined,
        parseValid: false,
        exact: false,
        semantic: { eligible: false, matched: false },
        correct: false,
      }),
    ]);
    expect(summary).toMatchObject({
      refusalCases: 1,
      refusalCorrect: 0,
      falseAnswers: 0,
    });
    expect(summary.refusalRecall).toBe(0);
  });

  it('aggregates answer, semantic and refusal counters', () => {
    const results: EvalResult[] = [
      baseResult({
        id: 'r1',
        semantic: { eligible: true, matched: true },
        latencyMs: 1,
      }),
      baseResult({
        id: 'r2',
        exact: false,
        semantic: { eligible: true, matched: true },
        latencyMs: 2,
      }),
      baseResult({
        id: 'r3',
        refused: true,
        parseValid: false,
        exact: false,
        correct: false,
        latencyMs: 3,
      }),
      baseResult({
        id: 'r4',
        expectRefusal: true,
        refused: true,
        expected: undefined,
        expression: undefined,
        parseValid: false,
        exact: false,
        semantic: { eligible: false, matched: false },
        correct: true,
        latencyMs: 4,
      }),
      baseResult({
        id: 'r5',
        expectRefusal: true,
        refused: false,
        expected: undefined,
        exact: false,
        semantic: { eligible: false, matched: false },
        correct: false,
        latencyMs: 5,
      }),
    ];
    const summary = summarizeResults(results);
    expect(summary).toMatchObject({
      total: 5,
      answerCases: 3,
      refusalCases: 2,
      answeredAnswerCases: 2,
      exactMatches: 1,
      semanticEligible: 2,
      semanticMatches: 2,
      refusalCorrect: 1,
      falseAnswers: 1,
    });
    expect(summary.exactRate).toBeCloseTo(1 / 3);
    expect(summary.semanticRate).toBe(1);
    expect(summary.refusalRecall).toBe(0.5);
    expect(summary.falseAnswerRate).toBe(0.5);
    expect(summary.selectiveAccuracy).toBeCloseTo(2 / 3);
    expect(summary.coverage).toBeCloseTo(2 / 3);
    expect(summary.p50LatencyMs).toBe(3);
    expect(summary.p95LatencyMs).toBe(5);
  });

  it('groups reports by category and perturbation kind', () => {
    const comparison = baseResult({ id: 'c1', category: 'comparison', latencyMs: 2 });
    const comparison2 = baseResult({ id: 'c2', category: 'comparison', latencyMs: 4 });
    const boolean = baseResult({ id: 'b1', category: 'boolean', latencyMs: 6 });
    const synonym = baseResult({ id: 'p1', kind: 'synonyms', latencyMs: 8 });
    const kindless = baseResult({ id: 'p2', latencyMs: 10 });
    const report = buildReport([comparison, comparison2, boolean], [synonym, kindless]);
    expect(Object.keys(report.corpus.byCategory)).toEqual(['boolean', 'comparison']);
    expect(report.corpus.byCategory.comparison?.total).toBe(2);
    expect(report.perturbations.byKind).toEqual({ synonyms: expect.anything() });
    expect(report.perturbations.overall.total).toBe(2);
    expect(report.results.corpus).not.toBe([comparison, comparison2, boolean]);
  });

  it('creates latency-free baselines and ignores undefined category entries', () => {
    const report = buildReport(
      [baseResult({ id: 'a', category: 'comparison' })],
      [baseResult({ id: 'b', kind: 'synonyms' })],
    );
    report.corpus.byCategory.range = undefined;
    report.perturbations.byKind.particles = undefined;
    const baseline = createBaseline(report);
    expect(baseline.corpus.byCategory.range).toBeUndefined();
    expect(baseline.corpus.byCategory.comparison?.exactRate).toBe(1);
    expect(baseline.perturbations.byKind.particles).toBeUndefined();
    expect(baseline.perturbations.byKind.synonyms?.exactRate).toBe(1);
    expect('p50LatencyMs' in baseline.corpus.overall).toBe(false);
  });

  it('detects regressions, missing categories and metric nulls', () => {
    const passing = buildReport(
      [
        baseResult({
          id: 'c1',
          category: 'comparison',
          semantic: { eligible: true, matched: true },
        }),
        baseResult({ id: 'r1', category: 'ambiguous', expectRefusal: true, refused: true }),
      ],
      [baseResult({ id: 'p1', kind: 'synonyms' })],
    );
    const baseline = createBaseline(passing);
    expect(compareToBaseline(passing, baseline)).toEqual([]);

    const failing = buildReport(
      [
        baseResult({
          id: 'c1',
          category: 'comparison',
          exact: false,
          correct: false,
          semantic: { eligible: true, matched: false },
        }),
        baseResult({
          id: 'r1',
          category: 'ambiguous',
          expectRefusal: true,
          refused: false,
          correct: false,
        }),
        baseResult({
          id: 'c2',
          category: 'boolean',
          correct: true,
        }),
        baseResult({
          id: 'c3',
          category: 'comparison',
          refused: true,
          parseValid: false,
          exact: false,
          semantic: { eligible: false, matched: false },
          correct: false,
        }),
      ],
      [
        baseResult({ id: 'p1', kind: 'synonyms', exact: false, correct: false }),
        baseResult({ id: 'p2', kind: 'word-order' }),
      ],
    );
    const regressions = compareToBaseline(failing, baseline);
    const scopes = regressions.map((regression) => `${regression.scope}.${regression.metric}`);
    expect(scopes).toContain('corpus.overall.exactRate');
    expect(scopes).toContain('corpus.overall.falseAnswerRate');
    expect(scopes).toContain('corpus.overall.semanticRate');
    expect(scopes).toContain('corpus.overall.coverage');
    expect(scopes).toContain('corpus.comparison.exactRate');
    expect(scopes).toContain('corpus.ambiguous.falseAnswerRate');
    expect(scopes).toContain('perturbations.overall.exactRate');
    expect(scopes).toContain('perturbations.synonyms.exactRate');

    // A whole category disappearing from a report is itself a regression.
    const missingCategory = buildReport([baseResult({ id: 'c1', category: 'comparison' })], []);
    const missingBaseline = createBaseline(
      buildReport(
        [
          baseResult({ id: 'c1', category: 'comparison' }),
          baseResult({ id: 'b1', category: 'boolean' }),
        ],
        [baseResult({ id: 'p1', kind: 'synonyms' })],
      ),
    );
    const missingRegressions = compareToBaseline(missingCategory, missingBaseline);
    expect(missingRegressions).toContainEqual({
      scope: 'corpus.boolean',
      metric: 'present',
      baseline: 1,
      current: 0,
    });

    // Undefined entries in the baseline groups are skipped.
    const withUndefined: BaselineSnapshot = {
      ...baseline,
      corpus: {
        ...baseline.corpus,
        byCategory: { ...baseline.corpus.byCategory, range: undefined },
      },
      perturbations: {
        ...baseline.perturbations,
        byKind: { ...baseline.perturbations.byKind, particles: undefined },
      },
    };
    expect(compareToBaseline(passing, withUndefined)).toEqual([]);

    // A baseline null metric is not a floor.
    const refusalOnly = buildReport(
      [baseResult({ id: 'r1', expectRefusal: true, refused: true, correct: true })],
      [],
    );
    expect(compareToBaseline(refusalOnly, createBaseline(refusalOnly))).toEqual([]);

    // Tolerance accepts a small dip, zero tolerance rejects it.
    const lower = buildReport(
      [baseResult({ id: 'c1', exact: false, correct: false }), baseResult({ id: 'c2' })],
      [],
    );
    const fullBaseline = createBaseline(
      buildReport([baseResult({ id: 'c1' }), baseResult({ id: 'c2' })], []),
    );
    expect(compareToBaseline(lower, fullBaseline)).not.toEqual([]);
    expect(compareToBaseline(lower, fullBaseline, 0.6)).toEqual([]);
  });

  it('formats reports and regressions', () => {
    const report = buildReport(
      [
        baseResult({ id: 'c1', category: 'comparison', latencyMs: 1 }),
        baseResult({
          id: 'a1',
          category: 'ambiguous',
          expectRefusal: true,
          refused: true,
          correct: true,
          latencyMs: 3,
        }),
      ],
      [baseResult({ id: 'p1', kind: 'synonyms', latencyMs: 2 })],
    );
    report.corpus.byCategory.range = undefined;
    report.perturbations.byKind.particles = undefined;
    const text = formatReport(report);
    expect(text).toContain('Corpus (2 cases)');
    expect(text).toContain('OVERALL');
    expect(text).toContain('n/a');
    expect(text).toContain('100.0%');
    expect(text).toContain('Perturbations (1 cases)');
    expect(text).toContain('synonyms');
    expect(formatRegressions([])).toBe('');
    expect(
      formatRegressions([
        { scope: 'corpus.overall', metric: 'exactRate', baseline: 1, current: 0.5 },
        { scope: 'corpus.overall', metric: 'semanticRate', baseline: 1, current: null },
        { scope: 'corpus.overall', metric: 'total', baseline: 2, current: 1 },
        { scope: 'corpus.overall', metric: 'selectiveAccuracy', baseline: 1, current: 0.5 },
        { scope: 'corpus.overall', metric: 'coverage', baseline: 1, current: 1 },
      ]),
    ).toBe(
      [
        'corpus.overall.exactRate: 100.0% -> 50.0%',
        'corpus.overall.semanticRate: 100.0% -> n/a',
        'corpus.overall.total: 2 -> 1',
        'corpus.overall.selectiveAccuracy: 100.0% -> 50.0%',
        'corpus.overall.coverage: 100.0% -> 100.0%',
      ].join('\n'),
    );
  });
});

describe('eval CLI', () => {
  const corpusJson = JSON.stringify([
    {
      id: 'ok',
      category: 'comparison',
      input: '订单金额大于1000',
      expected: '#订单金额 > 1000',
    },
    {
      id: 'ref',
      category: 'ambiguous',
      input: '大于1000',
      expectRefusal: true,
      refusalType: 'offline-unmatched',
    },
  ]);
  const perturbationsJson = JSON.stringify([
    { id: 'p1', sourceId: 'ok', kind: 'punctuation', input: '订单金额大于1000。' },
  ]);
  const failingCorpusJson = JSON.stringify([
    {
      id: 'bad',
      category: 'comparison',
      input: '订单金额大于1000',
      expected: '#amount > 1',
    },
  ]);
  const failingPerturbationsJson = JSON.stringify([
    { id: 'p1', sourceId: 'bad', kind: 'punctuation', input: '订单金额大于1000。' },
  ]);

  const setup = (files: Record<string, string>) => {
    const store = new Map<string, string>(Object.entries(files));
    const writes: Array<{ path: string; data: string }> = [];
    const deps = {
      readFile: (path: string): string => {
        const value = store.get(path);
        if (value === undefined) throw new Error(`missing file ${path}`);
        return value;
      },
      writeFile: (path: string, data: string): void => {
        writes.push({ path, data });
        store.set(path, data);
      },
    };
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    };
    return { store, writes, deps, out, err, io };
  };

  it('parses positional paths and baseline flags', () => {
    expect(parseCliArgs(['a.json', 'b.json'])).toEqual({
      corpusPath: 'a.json',
      perturbationsPath: 'b.json',
    });
    expect(parseCliArgs(['a.json', 'b.json', '--baseline', 'base.json'])).toEqual({
      corpusPath: 'a.json',
      perturbationsPath: 'b.json',
      baselinePath: 'base.json',
    });
    expect(parseCliArgs(['--write-baseline', 'out.json', 'a.json', 'b.json'])).toEqual({
      corpusPath: 'a.json',
      perturbationsPath: 'b.json',
      writeBaselinePath: 'out.json',
    });
    expect(() => parseCliArgs(['a.json'])).toThrow(/Expected two positional paths/);
    expect(() => parseCliArgs(['a.json', 'b.json', 'c.json'])).toThrow(
      /Expected two positional paths/,
    );
    expect(() => parseCliArgs(['a.json', 'b.json', '--unknown'])).toThrow(/Unknown option/);
    expect(() => parseCliArgs(['a.json', 'b.json', '--baseline'])).toThrow(/requires a path/);
    expect(() => parseCliArgs(['a.json', 'b.json', '--baseline', '--write-baseline'])).toThrow(
      /requires a path/,
    );
  });

  it('passes, writes a baseline and succeeds against it', async () => {
    const env = setup({ 'corpus.json': corpusJson, 'p.json': perturbationsJson });
    const wrote = await runEvaluationCli(
      ['corpus.json', 'p.json', '--write-baseline', 'base.json'],
      env.io,
      env.deps,
    );
    expect(wrote).toBe(0);
    expect(env.out.join('\n')).toContain('Corpus (2 cases)');
    expect(env.out.join('\n')).toContain('Baseline written to base.json.');
    expect(env.writes).toHaveLength(1);
    const baseline = JSON.parse(env.store.get('base.json') ?? '{}') as BaselineSnapshot;
    expect(baseline.corpus.overall.total).toBe(2);
    expect('p50LatencyMs' in baseline.corpus.overall).toBe(false);

    const env2 = setup({
      'corpus.json': corpusJson,
      'p.json': perturbationsJson,
      'base.json': env.store.get('base.json') ?? '',
    });
    const passed = await runEvaluationCli(
      ['corpus.json', 'p.json', '--baseline', 'base.json'],
      env2.io,
      env2.deps,
    );
    expect(passed).toBe(0);
    expect(env2.out.join('\n')).toContain('No regressions against the baseline.');

    const env3 = setup({ 'corpus.json': corpusJson, 'p.json': perturbationsJson });
    expect(await runEvaluationCli(['corpus.json', 'p.json'], env3.io, env3.deps)).toBe(0);
    expect(env3.out.join('\n')).toContain('All cases passed.');
  });

  it('fails on bad answers without writing a baseline', async () => {
    const env = setup({ 'corpus.json': failingCorpusJson, 'p.json': failingPerturbationsJson });
    const code = await runEvaluationCli(
      ['corpus.json', 'p.json', '--write-baseline', 'base.json'],
      env.io,
      env.deps,
    );
    expect(code).toBe(1);
    expect(env.err.join('\n')).toContain('2 case(s) failed');
    expect(env.err.join('\n')).toContain('bad:');
    expect(env.writes).toHaveLength(0);

    const env2 = setup({ 'corpus.json': failingCorpusJson, 'p.json': failingPerturbationsJson });
    expect(await runEvaluationCli(['corpus.json', 'p.json'], env2.io, env2.deps)).toBe(1);
    expect(env2.out.join('\n')).not.toContain('All cases passed.');
  });

  it('fails when the report regresses against the baseline', async () => {
    const passingEnv = setup({ 'corpus.json': corpusJson, 'p.json': perturbationsJson });
    await runEvaluationCli(
      ['corpus.json', 'p.json', '--write-baseline', 'base.json'],
      passingEnv.io,
      passingEnv.deps,
    );
    const patched = JSON.stringify([
      JSON.parse(corpusJson)[0],
      JSON.parse(corpusJson)[1],
      {
        id: 'worse',
        category: 'comparison',
        input: '金额大于1000',
        expected: '#amount > 1000000',
      },
    ]);
    const env = setup({
      'corpus.json': patched,
      'p.json': perturbationsJson,
      'base.json': passingEnv.store.get('base.json') ?? '',
    });
    const code = await runEvaluationCli(
      ['corpus.json', 'p.json', '--baseline', 'base.json'],
      env.io,
      env.deps,
    );
    expect(code).toBe(1);
    expect(env.err.join('\n')).toContain('Evaluation regressed against the baseline:');
    expect(env.err.join('\n')).toContain('corpus.overall.exactRate');
  });

  it('reports argument, parse, file and baseline errors', async () => {
    const emptyEnv = setup({});
    expect(await runEvaluationCli([], emptyEnv.io, emptyEnv.deps)).toBe(1);
    expect(emptyEnv.err.join('\n')).toContain('Error:');

    const missingEnv = setup({ 'corpus.json': corpusJson, 'p.json': perturbationsJson });
    expect(await runEvaluationCli(['corpus.json', 'p.json'], missingEnv.io, missingEnv.deps)).toBe(
      0,
    );

    const badJsonEnv = setup({ 'corpus.json': '{bad', 'p.json': perturbationsJson });
    expect(await runEvaluationCli(['corpus.json', 'p.json'], badJsonEnv.io, badJsonEnv.deps)).toBe(
      1,
    );
    expect(badJsonEnv.err.join('\n')).toContain('invalid JSON');

    const missingFileEnv = setup({ 'p.json': perturbationsJson });
    expect(
      await runEvaluationCli(['missing.json', 'p.json'], missingFileEnv.io, missingFileEnv.deps),
    ).toBe(1);
    expect(missingFileEnv.err.join('\n')).toContain('missing file missing.json');

    const badBaselineEnv = setup({
      'corpus.json': corpusJson,
      'p.json': perturbationsJson,
      'base.json': JSON.stringify({}),
    });
    expect(
      await runEvaluationCli(
        ['corpus.json', 'p.json', '--baseline', 'base.json'],
        badBaselineEnv.io,
        badBaselineEnv.deps,
      ),
    ).toBe(1);
    expect(badBaselineEnv.err.join('\n')).toContain('not a baseline snapshot');

    const stringThrowEnv = {
      readFile: (): string => {
        throw 'boom';
      },
      writeFile: (): void => {},
    };
    const io = { stdout: () => {}, stderr: () => {} };
    expect(await runEvaluationCli(['a', 'b'], io, stringThrowEnv)).toBe(1);
  });
});

describe('evaluation datasets', () => {
  const read = (name: string): unknown =>
    JSON.parse(readFileSync(fileURLToPath(new URL(`../../eval/${name}`, import.meta.url)), 'utf8'));

  it('passes every corpus case', async () => {
    const cases = parseCorpus(read('corpus.json'));
    expect(cases.length).toBeGreaterThan(40);
    const results = await evaluateSuite(cases);
    const failures = results.filter((result) => !result.correct);
    expect(failures.map((failure) => `${failure.id}: ${failure.detail}`)).toEqual([]);
  });

  it('passes every perturbation case', async () => {
    const cases = parseCorpus(read('corpus.json'));
    const perturbations = parsePerturbations(read('perturbations.json'), cases);
    expect(perturbations.length).toBeGreaterThan(10);
    const results = await evaluateSuite(perturbations);
    const failures = results.filter((result) => !result.correct);
    expect(failures.map((failure) => `${failure.id}: ${failure.detail}`)).toEqual([]);
  });
});
