/**
 * Shared LLMProvider contract, run against the WebLLM provider.
 *
 * Only the WebLLM engine boundary is stubbed: the provider itself, its
 * timeout/retry loop, streaming fallback and GBNF grammar generation are real.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  providerContractChecks,
  type ContextSchema,
  type LLMPrompt,
  type ProviderContractHarness,
  type ProviderContractOutcome,
} from '@agentix-e/nl2spel';
import { WebLLMProvider } from '../webllm-provider.js';
import { GBNFGenerator } from '../gbnf-generator.js';

const mockCreateCompletion = vi.fn();
const mockCreateMLCEngine = vi.fn().mockResolvedValue({
  chat: { completions: { create: mockCreateCompletion } },
});

vi.mock('@mlc-ai/web-llm', () => ({
  CreateMLCEngine: mockCreateMLCEngine,
}));

const PROMPT: LLMPrompt = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: {
      name: 'order',
      type: 'Order',
      fields: { amount: { type: 'number' } },
      methods: {},
    },
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

const queue: ProviderContractOutcome[] = [];
let calls = 0;

mockCreateCompletion.mockImplementation(async () => {
  calls += 1;
  const outcome = queue.shift();
  if (outcome === undefined) throw new Error('no scripted outcome');
  if (outcome.kind === 'hang') return new Promise(() => {});
  if (outcome.kind === 'error') throw new Error(outcome.message);
  return {
    choices: [{ message: { content: outcome.text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  };
});

const harness: ProviderContractHarness = {
  provider: new WebLLMProvider({ model: 'gemma-2-2b-it' }),
  unavailable: null,
  prompt: PROMPT,
  secrets: [],
  script: (outcome) => queue.push(outcome),
  callCount: () => calls,
  reset: () => {
    queue.length = 0;
    calls = 0;
  },
};

describe('WebLLMProvider — LLMProvider contract', () => {
  for (const check of providerContractChecks(harness)) {
    it(check.name, check.run);
  }

  it('generates a GBNF grammar that covers the contract prompt schema', () => {
    const grammar = new GBNFGenerator().generate(PROMPT.contextSchema as ContextSchema);
    expect(grammar).toMatch(/^root ::= expression$/m);
    expect(grammar).toContain('"order"');
    expect(grammar).toContain('"amount"');
  });
});
