import { describe, it, expect, vi } from 'vitest';
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';
import { PatternMatcher } from '../pattern/pattern-matcher.js';
import { BUILTIN_PATTERNS } from '../pattern/builtin-patterns.js';
import { TemplateEngine } from '../template/template-engine.js';
import { IntentClassifier } from '../template/intent-classifier.js';
import { ValidationPipeline } from '../validation/validation-pipeline.js';
import { UnconvertibleClauseError } from '../pattern/clause-splitter.js';
import type { LLMProvider } from '../provider/llm-provider.js';
import type { ContextSchema } from '@agentix-e/spel-ts';

/**
 * Regression suite for the defects fixed in the 1.4.2 pass:
 *
 *  - slot substitution must emit values literally (`$` and `{x}` are data);
 *  - the engine options `debug`, `minConfidence`, `enableValidation`,
 *    `enableSelfCorrection`, `language` and the constructor thresholds must
 *    actually take effect;
 *  - the template layer must not emit `{{18, 60}}`, `#order.status == true`
 *    for a status check, or an unfilled `(${left}) and (${right})`;
 *  - the context stage must understand Chinese references and bean names.
 */

const ORDER_SCHEMA: ContextSchema = {
  root: {
    name: 'order',
    type: 'Order',
    fields: {
      amount: { type: 'number', description: '订单金额' },
      status: { type: 'string', description: '订单状态' },
      remark: { type: 'string', description: '备注' },
      paid: { type: 'boolean', description: '是否支付' },
      items: { type: 'array', isCollection: true, elementType: 'object' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

function mockProvider(
  name: string,
  responses: string[],
): LLMProvider & { generate: ReturnType<typeof vi.fn> } {
  let call = 0;
  const generate = vi.fn().mockImplementation(async () => {
    const text = responses[Math.min(call, responses.length - 1)] ?? '';
    call += 1;
    return {
      text,
      model: `${name}-model`,
      usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
      latencyMs: 1,
      finishReason: 'stop' as const,
      providerName: name,
    };
  });
  return {
    name,
    capabilities: {
      maxContextTokens: 8192,
      supportsGrammarConstraint: false,
      supportsStreaming: false,
      supportsStructuredOutput: false,
      offlineAvailable: false,
    },
    generate,
    isAvailable: vi.fn().mockResolvedValue(true),
  };
}

describe('slot substitution keeps values literal', () => {
  const matcher = new PatternMatcher(BUILTIN_PATTERNS);

  it('does not interpret $ patterns in a captured value', () => {
    const result = matcher.match('订单备注包含$&');
    expect(result.spel).toBe("#订单备注.contains('$&')");
  });

  it('does not strip brace-like text from a captured value', () => {
    const result = matcher.match('订单备注包含{x}');
    expect(result.spel).toBe("#订单备注.contains('{x}')");
  });

  it('still substitutes multiple placeholders in one template', () => {
    const result = matcher.match('年龄在18到60之间');
    expect(result.spel).toBe('#age between {18, 60}');
  });
});

describe('engine options take effect', () => {
  it('applies patternMinConfidence in offlineOnly mode', async () => {
    const engine = new NL2SpelEngine({ patternMinConfidence: 0.99 });
    // CN-CMP-GT has confidence 0.95, below the configured floor, and the
    // template layer cannot answer with enough confidence either.
    await expect(engine.generate('金额大于1000', { offlineOnly: true })).rejects.toThrow(
      'Cannot generate expression offline',
    );
  });

  it('populates debugInfo for an offline pattern match when debug is true', async () => {
    const engine = new NL2SpelEngine();
    const result = await engine.generate('订单金额大于1000', {
      offlineOnly: true,
      debug: true,
    });
    expect(result.debugInfo).toBeDefined();
    expect(result.debugInfo!.patternMatch).toEqual({
      matched: true,
      patternId: 'CN-CMP-GT',
      spel: '#订单金额 > 1000',
    });
    expect(result.debugInfo!.intent?.primary).toBeTruthy();
    expect(result.debugInfo!.intent?.complexity).toBeGreaterThanOrEqual(0);
  });

  it('omits debugInfo when debug is not requested', async () => {
    const engine = new NL2SpelEngine();
    const result = await engine.generate('订单金额大于1000', { offlineOnly: true });
    expect(result.debugInfo).toBeUndefined();
  });

  it('populates template debugInfo for an offline template result', async () => {
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 0,
    });
    const result = await engine.generate('金额大于1000', {
      offlineOnly: true,
      debug: true,
      minConfidence: 0,
    });
    expect(result.strategy).toBe('template');
    expect(result.debugInfo!.template?.templateName).toBe('COMPARISON-SIMPLE');
    expect(result.debugInfo!.template?.expression).toBe(result.expression);
  });

  it('rejects an offline template with unfilled slots instead of emitting ${...}', async () => {
    const engine = new NL2SpelEngine({ patternMinConfidence: 1.1 });
    await expect(engine.generate('选择', { offlineOnly: true, minConfidence: 0 })).rejects.toThrow(
      'Cannot generate expression offline',
    );
  });

  it('enforces minConfidence on an accepted pattern result', async () => {
    const engine = new NL2SpelEngine();
    await expect(
      engine.generate('备注为空', { offlineOnly: true, minConfidence: 0.99 }),
    ).rejects.toThrow('confidence 0.98 is below the minimum 0.99');
  });

  it('populates debugInfo for a routed LLM result', async () => {
    const engine = new NL2SpelEngine();
    engine.registerProvider(mockProvider('alpha', ['#order.complex > 1']));
    const result = await engine.generate('请理解这个复杂的规则表达式', {
      debug: true,
    });
    expect(result.strategy).toBe('llm-api');
    expect(result.debugInfo!.provider).toEqual({ name: 'alpha', model: 'alpha-model' });
    expect(result.debugInfo!.corrections).toEqual({ attempts: 0 });
    expect(result.debugInfo!.patternMatch).toBeDefined();
  });

  it('skips validation when enableValidation is false', async () => {
    const engine = new NL2SpelEngine();
    // `#amount` is not declared by this schema, so validation would reject it.
    const mismatchSchema: ContextSchema = {
      root: {
        name: 'invoice',
        type: 'Invoice',
        fields: { total: { type: 'number' } },
        methods: {},
      },
      variables: {},
      beans: {},
      types: {},
      functions: {},
    };
    const result = await engine.generate('金额大于1000', {
      contextSchema: mismatchSchema,
      enableValidation: false,
    });
    expect(result.strategy).toBe('pattern');
    expect(result.expression).toBe('#amount > 1000');

    // With validation on, the same call has no valid layer and no provider.
    await expect(
      engine.generate('金额大于1000', { contextSchema: mismatchSchema }),
    ).rejects.toThrow();
  });

  it('disables the self-correction loop when enableSelfCorrection is false', async () => {
    const engine = new NL2SpelEngine();
    const provider = mockProvider('alpha', ['#amount >', '#amount > 5']);
    engine.registerProvider(provider);

    const plain = await engine.generate('请理解这个复杂规则', {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: false,
      debug: true,
    });
    expect(provider.generate).toHaveBeenCalledTimes(1);
    expect(plain.debugInfo!.corrections).toEqual({ attempts: 0 });

    provider.generate.mockClear();
    const correctingEngine = new NL2SpelEngine();
    const correctingProvider = mockProvider('alpha', ['#amount >', '#amount > 5']);
    correctingEngine.registerProvider(correctingProvider);
    const corrected = await correctingEngine.generate('请理解这个复杂规则', {
      contextSchema: ORDER_SCHEMA,
      debug: true,
    });
    expect(correctingProvider.generate.mock.calls.length).toBe(2);
    expect(corrected.expression).toBe('#amount > 5');
    expect(corrected.debugInfo!.corrections).toEqual({ attempts: 1 });
  });

  it('passes the selected language to the prompt builder', async () => {
    const engine = new NL2SpelEngine();
    const provider = mockProvider('alpha', ['#order.x > 1']);
    engine.registerProvider(provider);

    await engine.generate('请理解这个复杂规则', { language: 'en' });
    const enPrompt = provider.generate.mock.calls[0]![0] as { user: string };
    expect(enPrompt.user).toContain('## Few-Shot Examples');

    provider.generate.mockClear();
    await engine.generate('请理解这个复杂规则', { language: 'zh' });
    const zhPrompt = provider.generate.mock.calls[0]![0] as { user: string };
    expect(zhPrompt.user).toContain('## Examples (Few-Shot)');
  });

  it('honours preferredProvider per call', async () => {
    const engine = new NL2SpelEngine();
    const alpha = mockProvider('alpha', ['#alpha > 1']);
    const beta = mockProvider('beta', ['#beta > 1']);
    engine.registerProvider(alpha);
    engine.registerProvider(beta);

    const result = await engine.generate('请理解这个复杂规则', {
      preferredProvider: 'beta',
      debug: true,
    });
    expect(result.expression).toBe('#beta > 1');
    expect(result.debugInfo!.provider?.name).toBe('beta');
    expect(alpha.generate).not.toHaveBeenCalled();
  });

  it('passes runtime options through the router', async () => {
    const engine = new NL2SpelEngine();
    const provider = mockProvider('alpha', ['#amount >']);
    engine.registerProvider(provider);
    // enableSelfCorrection=false must reach the router even when the router
    // config enables it, and the invalid expression is returned untouched.
    const result = await engine.generate('请理解这个复杂规则', {
      contextSchema: ORDER_SCHEMA,
      enableValidation: true,
      enableSelfCorrection: false,
    });
    expect(result.expression).toBe('#amount >');
    expect(provider.generate).toHaveBeenCalledTimes(1);
  });
});

describe('template layer output', () => {
  const classifier = new IntentClassifier();

  it('renders a range with single braces', () => {
    const engine = new TemplateEngine(ORDER_SCHEMA);
    const result = engine.generate('年龄在18到60之间', classifier.classify('年龄在18到60之间'));
    expect(result).not.toBeNull();
    expect(result!.expression).toBe('#order.age between {18, 60}');
  });

  it('does not answer a status check as a boolean', () => {
    const engine = new TemplateEngine();
    const input = '订单状态是已发货';
    const result = engine.generate(input, classifier.classify(input));
    expect(result).toBeNull();
  });

  it('keeps a genuine boolean assertion', () => {
    const engine = new TemplateEngine(ORDER_SCHEMA);
    const input = 'paid is true';
    const result = engine.generate(input, classifier.classify(input));
    expect(result).not.toBeNull();
    expect(result!.expression).toContain('== true');
  });

  it('marks logical templates as unfilled rather than emitting raw clauses', () => {
    const engine = new TemplateEngine();
    const input = '金额大于100且已确认';
    const result = engine.generate(input, classifier.classify(input));
    expect(result).not.toBeNull();
    expect(result!.unfilledSlots.length).toBeGreaterThan(0);
    expect(result!.expression).toContain('${left}');
  });

  it('names the field of a bare Chinese question', () => {
    const engine = new TemplateEngine();
    const input = '是否已支付';
    const result = engine.generate(input, classifier.classify(input));
    expect(result).not.toBeNull();
    expect(result!.expression).toBe('#order.已支付');
  });
});

describe('context validation understands Unicode references', () => {
  const pipeline = new ValidationPipeline();

  it('accepts a Chinese reference declared by the schema', async () => {
    const schema: ContextSchema = {
      root: {
        name: 'order',
        type: 'Order',
        fields: { 金额: { type: 'number' }, 备注: { type: 'string' } },
        methods: {},
      },
      variables: {},
      beans: {},
      types: {},
      functions: {},
    };
    const ok = await pipeline.validate('#金额 > 100', schema);
    expect(ok.valid).toBe(true);

    const missing = await pipeline.validate('#折扣 > 0', schema);
    expect(missing.valid).toBe(false);
    expect(missing.errors.map((e) => e.code)).toContain('CTX-UNKNOWN_REF');
  });

  it('checks a Chinese field on the root reference', async () => {
    const schema: ContextSchema = {
      root: {
        name: 'order',
        type: 'Order',
        fields: { 金额: { type: 'number' } },
        methods: {},
      },
      variables: {},
      beans: {},
      types: {},
      functions: {},
    };
    expect((await pipeline.validate('#order.金额 > 0', schema)).valid).toBe(true);
    const bad = await pipeline.validate('#order.折扣 > 0', schema);
    expect(bad.errors.map((e) => e.code)).toContain('CTX-UNKNOWN_FIELD');
  });

  it('resolves Chinese bean names', async () => {
    const schema: ContextSchema = {
      root: null,
      variables: {},
      beans: { 订单服务: { type: 'OrderService' } },
      types: {},
      functions: {},
    };
    expect((await pipeline.validate('@订单服务.isReady()', schema)).valid).toBe(true);
    const bad = await pipeline.validate('@不存在.isReady()', schema);
    expect(bad.errors.map((e) => e.code)).toContain('CTX-UNKNOWN_BEAN');
  });

  it('reports a self-comparison on a Chinese field', async () => {
    const result = await pipeline.validate('#金额 == #金额');
    expect(result.warnings.map((w) => w.code)).toContain('SEM-SELF_COMPARE');
  });
});

describe('offline refusal behaviour', () => {
  it('throws UnconvertibleClauseError for a partly convertible sentence', async () => {
    const engine = new NL2SpelEngine();
    await expect(
      engine.generate('金额大于1000且订单已确认', { offlineOnly: true }),
    ).rejects.toBeInstanceOf(UnconvertibleClauseError);
  });
});
