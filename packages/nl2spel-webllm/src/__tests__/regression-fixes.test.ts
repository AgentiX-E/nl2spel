import { describe, it, expect, vi, beforeEach } from 'vitest';
import { WebLLMProvider } from '../webllm-provider.js';
import { GBNFGenerator } from '../gbnf-generator.js';
import type { ContextSchema } from '@agentix-e/nl2spel';

const mockCreateCompletions = vi.fn();
const mockEngineInstance = {
  chat: { completions: { create: mockCreateCompletions } },
};
const mockCreateMLCEngine = vi.fn().mockResolvedValue(mockEngineInstance);

vi.mock('@mlc-ai/web-llm', () => ({
  CreateMLCEngine: mockCreateMLCEngine,
}));

const PROMPT = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: { name: 'order', type: 'Order', fields: {}, methods: {} },
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

describe('WebLLMProvider regression fixes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateMLCEngine.mockResolvedValue(mockEngineInstance);
    mockCreateCompletions.mockResolvedValue({
      choices: [{ message: { content: '#order.amount > 1000' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });

  it('allows a retry after a failed initialization', async () => {
    mockCreateMLCEngine
      .mockRejectedValueOnce(new Error('download failed'))
      .mockResolvedValueOnce(mockEngineInstance);

    const provider = new WebLLMProvider({ model: 'gemma-2-2b-it' });
    await expect(provider.initialize()).rejects.toThrow('WebLLM initialization failed');
    // The rejected promise must not stay cached forever.
    await expect(provider.initialize()).resolves.toBeUndefined();
    expect(mockCreateMLCEngine).toHaveBeenCalledTimes(2);

    const response = await provider.generate(PROMPT);
    expect(response.text).toBe('#order.amount > 1000');
  });

  it('awaits an asynchronous engine unload on dispose', async () => {
    let completed = false;
    const unload = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          setTimeout(() => {
            completed = true;
            resolve();
          }, 5);
        }),
    );
    mockCreateMLCEngine.mockResolvedValueOnce({
      chat: { completions: { create: mockCreateCompletions } },
      unload,
    });

    const provider = new WebLLMProvider({ model: 'gemma-2-2b-it' });
    await provider.initialize();
    await provider.dispose();
    expect(unload).toHaveBeenCalledTimes(1);
    expect(completed).toBe(true);
  });

  it('initializes on demand when generateStream is the first call', async () => {
    const provider = new WebLLMProvider({ model: 'gemma-2-2b-it' });
    const chunks = [];
    for await (const chunk of provider.generateStream!(PROMPT)) {
      chunks.push(chunk);
    }
    expect(mockCreateMLCEngine).toHaveBeenCalledTimes(1);
    expect(mockCreateCompletions).toHaveBeenCalledTimes(1);
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.done).toBe(true);
    expect(chunks[0]!.delta).toBe('#order.amount > 1000');
  });
});

describe('GBNFGenerator regression fixes', () => {
  it('restricts the root rule to a number when restrictTo=number', () => {
    const grammar = new GBNFGenerator({ restrictTo: 'number' }).generate();
    expect(grammar).toMatch(/^root ::= number$/m);
  });

  it('restricts the root rule to a string when restrictTo=string', () => {
    const grammar = new GBNFGenerator({ restrictTo: 'string' }).generate();
    expect(grammar).toMatch(/^root ::= string$/m);
  });

  it('injects only identifiers declared by the schema', () => {
    const schema: ContextSchema = {
      root: {
        name: 'order',
        type: 'Order',
        fields: { 金额: { type: 'number' }, amount: { type: 'number' } },
        methods: {},
      },
      variables: {},
      beans: {},
      types: {},
      functions: { discount: { returnType: 'number', params: [] } },
    };
    const grammar = new GBNFGenerator().generate(schema);
    expect(grammar).toContain('"order"');
    expect(grammar).toContain('"amount"');
    expect(grammar).toContain('"金额"');
    expect(grammar).toContain('"discount"');
    // No hard-coded vocabulary that the schema never declared.
    expect(grammar).not.toContain('"paid"');
    expect(grammar).not.toContain('"remark"');
    expect(grammar).not.toContain('"user"');
  });

  it('tolerates a root schema with no fields map', () => {
    const schema = {
      root: { name: 'order', type: 'Order', methods: {} },
      variables: {},
      beans: {},
      types: {},
      functions: {},
    } as unknown as ContextSchema;
    const grammar = new GBNFGenerator().generate(schema);
    expect(grammar).toContain('"order"');
  });

  it('falls back to a generic identifier rule for an empty schema', () => {
    const schema: ContextSchema = {
      root: null,
      variables: {},
      beans: {},
      types: {},
      functions: {},
    };
    const grammar = new GBNFGenerator().generate(schema);
    expect(grammar).toContain('identifier ::= letter (letter-or-digit | underscore)*');
    expect(grammar).not.toContain('general-identifier');
    expect(grammar).not.toMatch(/identifier ::= \(\)/);
  });
});
