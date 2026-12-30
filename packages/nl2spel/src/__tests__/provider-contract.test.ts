import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerContractChecks } from '../provider/provider-contract.js';
import type {
  LLMCapabilities,
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
  LLMStreamChunk,
  LLMUsage,
} from '../provider/llm-provider.js';
import type { ProviderContractOutcome } from '../provider/provider-contract.js';
import type { ProviderContractHarness } from '../provider/provider-contract.js';

const PROMPT: LLMPrompt = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: null,
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

interface Faults {
  name?: unknown;
  capabilities?: unknown;
  maxContextTokens?: unknown;
  flagType?: keyof LLMCapabilities;
  isAvailable?: 'non-boolean' | 'false' | 'flip';
  unavailableAvailable?: boolean;
  responseText?: string;
  providerName?: string;
  model?: unknown;
  latencyMs?: unknown;
  usage?: Partial<LLMUsage>;
  finishReason?: string;
  extraCalls?: boolean;
  countOffset?: number;
  neverFail?: boolean;
  rejectValue?: unknown;
  leakSecret?: boolean;
  timeoutMessage?: string;
  noStream?: boolean;
  streamFault?:
    | 'empty'
    | 'non-cumulative'
    | 'early-done'
    | 'missing-done'
    | 'wrong-text'
    | 'never-fails'
    | 'leak';
}

class UnavailableProvider implements LLMProvider {
  readonly name = 'fake-unavailable';
  readonly capabilities: LLMCapabilities = {
    maxContextTokens: 8192,
    supportsGrammarConstraint: false,
    supportsStreaming: false,
    supportsStructuredOutput: false,
    offlineAvailable: true,
  };
  private readonly answer: boolean;

  constructor(answer = false) {
    this.answer = answer;
  }

  async isAvailable(): Promise<boolean> {
    return this.answer;
  }

  async generate(): Promise<LLMResponse> {
    throw new Error('unavailable provider cannot generate');
  }
}

class FakeHarness implements ProviderContractHarness {
  readonly prompt = PROMPT;
  readonly provider: LLMProvider;
  readonly unavailable: LLMProvider | null;
  readonly secrets: readonly string[];
  private queue: ProviderContractOutcome[] = [];
  private calls = 0;

  constructor(
    private readonly faults: Faults = {},
    options: { available?: boolean; secrets?: readonly string[] } = {},
  ) {
    this.secrets = options.secrets ?? ['sk-fake-secret'];
    this.provider = new FakeProvider(this, faults);
    if (options.available === false) {
      this.unavailable = null;
    } else {
      this.unavailable = new UnavailableProvider(faults.unavailableAvailable === true);
    }
  }

  script(outcome: ProviderContractOutcome): void {
    this.queue.push(outcome);
  }

  next(): ProviderContractOutcome | undefined {
    this.calls += 1;
    return this.queue.shift();
  }

  countCalls(): void {
    this.calls += 1;
  }

  callCount(): number {
    return this.calls + (this.faults.countOffset ?? 0);
  }

  reset(): void {
    this.queue = [];
    this.calls = 0;
  }

  redact(message: string): string {
    let result = message;
    for (const secret of this.secrets) {
      result = result.split(secret).join('[REDACTED]');
    }
    return result;
  }
}

class FakeProvider implements LLMProvider {
  readonly name: string;
  readonly capabilities: LLMCapabilities;
  private availabilityCalls = 0;

  constructor(
    private readonly harness: FakeHarness,
    private readonly faults: Faults,
  ) {
    this.name = (faults.name === undefined ? 'fake-provider' : faults.name) as string;
    this.capabilities =
      faults.capabilities === undefined
        ? {
            maxContextTokens: (faults.maxContextTokens === undefined
              ? 8192
              : faults.maxContextTokens) as number,
            supportsGrammarConstraint:
              faults.flagType === 'supportsGrammarConstraint' ? ('yes' as never) : true,
            supportsStreaming: faults.flagType === 'supportsStreaming' ? ('yes' as never) : true,
            supportsStructuredOutput:
              faults.flagType === 'supportsStructuredOutput' ? ('yes' as never) : false,
            offlineAvailable: faults.flagType === 'offlineAvailable' ? ('yes' as never) : true,
          }
        : (faults.capabilities as LLMCapabilities);

    if (faults.noStream === true) {
      (this as { generateStream?: unknown }).generateStream = undefined;
    }
  }

  async isAvailable(): Promise<boolean> {
    switch (this.faults.isAvailable) {
      case 'non-boolean':
        return 'yes' as unknown as boolean;
      case 'false':
        return false;
      case 'flip':
        this.availabilityCalls += 1;
        return this.availabilityCalls === 1;
      default:
        return true;
    }
  }

  async generate(_prompt: LLMPrompt, options?: LLMGenerateOptions): Promise<LLMResponse> {
    const maxRetries = options?.maxRetries ?? 2;
    const retryDelayMs = options?.retryDelayMs ?? 1000;
    const timeoutMs = options?.timeout ?? 30000;
    let retry = 0;

    for (;;) {
      const outcome = this.harness.next();
      if (this.faults.extraCalls === true) this.harness.countCalls();
      if (outcome === undefined) throw new Error('no scripted outcome');
      if (outcome.kind === 'hang') {
        throw new Error(this.faults.timeoutMessage ?? `Request timed out after ${timeoutMs}ms`);
      }
      if (outcome.kind === 'error') {
        if (this.faults.neverFail === true) return this.response('#unaffected');
        if (retry < maxRetries) {
          retry += 1;
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs * retry));
          continue;
        }
        if (this.faults.rejectValue !== undefined) throw this.faults.rejectValue;
        const message =
          this.faults.leakSecret === true ? outcome.message : this.harness.redact(outcome.message);
        throw new Error(message);
      }
      return this.response(outcome.text);
    }
  }

  async *generateStream(
    _prompt: LLMPrompt,
    options?: LLMGenerateOptions,
  ): AsyncIterable<LLMStreamChunk> {
    const fault = this.faults.streamFault;
    const outcome = this.harness.next();
    if (outcome === undefined) throw new Error('no scripted outcome');
    if (fault === 'never-fails' && outcome.kind === 'error') {
      yield { delta: 'x', accumulated: 'x', done: true, finishReason: 'stop' };
      return;
    }
    if (outcome.kind === 'error') {
      const message = fault === 'leak' ? outcome.message : this.harness.redact(outcome.message);
      throw new Error(message);
    }
    if (outcome.kind === 'hang') {
      throw new Error(`Request timed out after ${options?.timeout ?? 0}ms`);
    }

    const text = outcome.text;
    switch (fault) {
      case 'empty':
        return;
      case 'non-cumulative':
        yield { delta: 'a', accumulated: 'a', done: false };
        yield { delta: 'b', accumulated: 'b', done: true };
        return;
      case 'early-done':
        yield { delta: text.slice(0, 1), accumulated: text.slice(0, 1), done: true };
        yield { delta: text.slice(1), accumulated: text, done: true };
        return;
      case 'missing-done':
        yield { delta: text.slice(0, 1), accumulated: text.slice(0, 1), done: false };
        yield { delta: text.slice(1), accumulated: text, done: false };
        return;
      case 'wrong-text':
        yield { delta: '#other', accumulated: '#other', done: true };
        return;
      default: {
        const midpoint = Math.min(text.length - 1, Math.max(1, Math.floor(text.length / 2)));
        const head = text.slice(0, midpoint);
        const tail = text.slice(midpoint);
        yield { delta: head, accumulated: head, done: false };
        yield { delta: tail, accumulated: text, done: true };
      }
    }
  }

  private response(scripted: string): LLMResponse {
    const faults = this.faults;
    const text = faults.responseText === undefined ? scripted.trim() : faults.responseText;
    const latency = faults.latencyMs === undefined ? 1 : faults.latencyMs;
    const usage: LLMUsage = {
      promptTokens: 1,
      completionTokens: 1,
      totalTokens: 2,
      ...faults.usage,
    };
    const model = faults.model === undefined ? 'fake-model' : faults.model;
    const finishReason = faults.finishReason === undefined ? 'stop' : faults.finishReason;
    const providerName = faults.providerName === undefined ? this.name : faults.providerName;
    return {
      text,
      model: model as string,
      usage,
      latencyMs: latency as number,
      finishReason: finishReason as LLMResponse['finishReason'],
      providerName,
    };
  }
}

interface FailureCase {
  readonly check: string;
  readonly faults: Faults;
  readonly message: RegExp;
}

const FAILURE_CASES: readonly FailureCase[] = [
  {
    check: 'declares a complete capability set',
    faults: { name: 42 },
    message: /provider\.name must be a non-empty string/,
  },
  {
    check: 'declares a complete capability set',
    faults: { name: '   ' },
    message: /provider\.name must be a non-empty string/,
  },
  {
    check: 'declares a complete capability set',
    faults: { capabilities: null },
    message: /capabilities must be an object/,
  },
  {
    check: 'declares a complete capability set',
    faults: { capabilities: 'not-an-object' },
    message: /capabilities must be an object/,
  },
  {
    check: 'declares a complete capability set',
    faults: { maxContextTokens: '8192' },
    message: /maxContextTokens must be a positive integer/,
  },
  {
    check: 'declares a complete capability set',
    faults: { maxContextTokens: 1.5 },
    message: /maxContextTokens must be a positive integer/,
  },
  {
    check: 'declares a complete capability set',
    faults: { maxContextTokens: 0 },
    message: /maxContextTokens must be a positive integer/,
  },
  {
    check: 'declares a complete capability set',
    faults: { flagType: 'supportsGrammarConstraint' },
    message: /capabilities\.supportsGrammarConstraint must be a boolean/,
  },
  {
    check: 'reports availability as a boolean',
    faults: { isAvailable: 'non-boolean' },
    message: /isAvailable\(\) must resolve to a boolean/,
  },
  {
    check: 'reports availability as a boolean',
    faults: { isAvailable: 'false' },
    message: /isAvailable\(\) === true/,
  },
  {
    check: 'reports availability as a boolean',
    faults: { isAvailable: 'flip' },
    message: /isAvailable\(\) must be stable/,
  },
  {
    check: 'reports availability as a boolean',
    faults: { unavailableAvailable: true },
    message: /unconfigured provider must report isAvailable\(\) === false/,
  },
  {
    check: 'generates a complete response',
    faults: { responseText: '#untrimmed' },
    message: /generate\(\) must trim the model output/,
  },
  {
    check: 'generates a complete response',
    faults: { providerName: 'someone-else' },
    message: /response\.providerName must be/,
  },
  {
    check: 'generates a complete response',
    faults: { model: '' },
    message: /response\.model must be a non-empty string/,
  },
  {
    check: 'generates a complete response',
    faults: { latencyMs: 'fast' },
    message: /response\.latencyMs must be a non-negative number/,
  },
  {
    check: 'generates a complete response',
    faults: { latencyMs: Number.NaN },
    message: /response\.latencyMs must be a non-negative number/,
  },
  {
    check: 'generates a complete response',
    faults: { latencyMs: -1 },
    message: /response\.latencyMs must be a non-negative number/,
  },
  {
    check: 'generates a complete response',
    faults: { usage: { totalTokens: -1 } },
    message: /response\.usage\.totalTokens must be a non-negative number/,
  },
  {
    check: 'generates a complete response',
    faults: { finishReason: 'unexpected' },
    message: /response\.finishReason must be one of/,
  },
  {
    check: 'generates a complete response',
    faults: { extraCalls: true },
    message: /must issue one backend request/,
  },
  {
    check: 'retries a transient failure and succeeds',
    faults: { responseText: '#wrong' },
    message: /retried request must return the successful response/,
  },
  {
    check: 'retries a transient failure and succeeds',
    faults: { countOffset: 1 },
    message: /must reach the backend twice/,
  },
  {
    check: 'stops after maxRetries',
    faults: { neverFail: true },
    message: /request should have been rejected/,
  },
  {
    check: 'stops after maxRetries',
    faults: { countOffset: 1 },
    message: /maxRetries: 2 must issue three requests/,
  },
  {
    check: 'stops after maxRetries',
    faults: { rejectValue: 'plain string rejection' },
    message: /rejection must be an Error instance/,
  },
  {
    check: 'stops after maxRetries',
    faults: { rejectValue: new Error('') },
    message: /error message must not be empty/,
  },
  {
    check: 'does not expose credentials in errors',
    faults: { leakSecret: true },
    message: /error message must not include a configured credential/,
  },
  {
    check: 'honours the timeout',
    faults: { timeoutMessage: 'Request cancelled' },
    message: /timeout error must explain the timeout/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { noStream: true },
    message: /generateStream must be implemented/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { streamFault: 'empty' },
    message: /generateStream must yield at least one chunk/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { streamFault: 'non-cumulative' },
    message: /chunk\.accumulated must equal the concatenation of deltas/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { streamFault: 'early-done' },
    message: /only the final chunk may set done/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { streamFault: 'missing-done' },
    message: /the final chunk must set done/,
  },
  {
    check: 'streams cumulative chunks ending with done',
    faults: { streamFault: 'wrong-text' },
    message: /streamed text must match the model output/,
  },
  {
    check: 'rejects a failed stream without exposing credentials',
    faults: { streamFault: 'never-fails' },
    message: /request should have been rejected/,
  },
  {
    check: 'rejects a failed stream without exposing credentials',
    faults: { streamFault: 'leak' },
    message: /stream errors must not include a configured credential/,
  },
];

function findCheck(harness: FakeHarness, name: string) {
  const check = providerContractChecks(harness).find((candidate) => candidate.name === name);
  if (check === undefined) throw new Error(`contract check '${name}' is not defined`);
  return check;
}

describe('providerContractChecks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('accepts a conforming provider', async () => {
    const harness = new FakeHarness();
    for (const check of providerContractChecks(harness)) {
      await expect(check.run()).resolves.toBeUndefined();
    }
  });

  it('accepts a provider with no unavailable state and no credentials', async () => {
    const harness = new FakeHarness({}, { available: false, secrets: [] });
    for (const check of providerContractChecks(harness)) {
      await expect(check.run()).resolves.toBeUndefined();
    }
  });

  it('fails a timeout that takes too long', async () => {
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => {
      now += 5000;
      return now;
    });
    const harness = new FakeHarness();
    await expect(findCheck(harness, 'honours the timeout').run()).rejects.toThrow(
      /timeout must abort promptly/,
    );
  });

  for (const { check, faults, message } of FAILURE_CASES) {
    it(`rejects ${message.source} when checking ${check}`, async () => {
      const harness = new FakeHarness(faults);
      await expect(findCheck(harness, check).run()).rejects.toThrow(message);
    });
  }
});
