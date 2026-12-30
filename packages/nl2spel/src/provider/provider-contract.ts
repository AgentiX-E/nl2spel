import type {
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
  LLMStreamChunk,
} from './llm-provider.js';

/**
 * Outcome the backing service returns for the next provider request.
 *
 * `transient` tells the harness how to map the failure onto its backend: a
 * retryable failure (HTTP 429/5xx, transport error) or a permanent one
 * (HTTP 4xx other than 429, invalid input). A conforming provider retries the
 * former and stops on the latter wherever its backend can tell them apart.
 */
export type ProviderContractOutcome =
  | { kind: 'text'; text: string }
  | { kind: 'error'; message: string; transient: boolean }
  | { kind: 'hang' };

/**
 * What a provider test supplies so the shared contract can drive the real
 * provider against a scripted backend.
 */
export interface ProviderContractHarness {
  /** Provider configured with `secrets`, ready to generate. */
  readonly provider: LLMProvider;

  /** Provider configured without credentials, or `null` when it has no such state. */
  readonly unavailable: LLMProvider | null;

  /** Prompt used by every check. */
  readonly prompt: LLMPrompt;

  /**
   * Non-empty credential values configured on the provider. None of them may
   * appear in an error message, even if the backend echoes them.
   */
  readonly secrets: readonly string[];

  /** Queue the outcome the backend returns for the next request. */
  script(outcome: ProviderContractOutcome): void;

  /** Number of backend requests issued since the last {@link reset}. */
  callCount(): number;

  /** Clear the queued outcomes and reset the request counter. */
  reset(): void;
}

/** One named check of the provider contract. */
export interface ProviderContractCheck {
  readonly name: string;
  run(): Promise<void>;
}

const FINISH_REASONS: readonly string[] = ['stop', 'length', 'content_filter', 'error'];
const CAPABILITY_FLAGS = [
  'supportsGrammarConstraint',
  'supportsStreaming',
  'supportsStructuredOutput',
  'offlineAvailable',
] as const;
const USAGE_FIELDS = ['promptTokens', 'completionTokens', 'totalTokens'] as const;
const BASE_OPTIONS: LLMGenerateOptions = { maxRetries: 0, timeout: 5000 };

function fail(providerName: string, message: string): never {
  throw new Error(`Provider contract violation [${providerName}]: ${message}`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

async function expectRejection(providerName: string, work: Promise<unknown>): Promise<Error> {
  let rejected = false;
  let caught: unknown;
  try {
    await work;
  } catch (error) {
    rejected = true;
    caught = error;
  }
  if (!rejected) fail(providerName, 'request should have been rejected');
  if (!(caught instanceof Error)) fail(providerName, 'rejection must be an Error instance');
  if (caught.message.trim().length === 0) fail(providerName, 'error message must not be empty');
  return caught;
}

async function collectStream(
  provider: LLMProvider,
  prompt: LLMPrompt,
  options: LLMGenerateOptions,
): Promise<LLMStreamChunk[]> {
  const stream = provider.generateStream;
  if (stream === undefined) fail(provider.name, 'generateStream must be implemented');
  const chunks: LLMStreamChunk[] = [];
  for await (const chunk of stream.call(provider, prompt, options)) {
    chunks.push(chunk);
  }
  return chunks;
}

/**
 * The shared LLMProvider contract.
 *
 * Every provider package runs these checks against the same harness shape so
 * that swapping a provider cannot silently change timeout, retry, streaming or
 * error semantics.
 *
 * @param harness Scripted backend and provider factories for the implementation under test.
 * @returns Named checks; each resolves when the provider honours that clause.
 */
export function providerContractChecks(harness: ProviderContractHarness): ProviderContractCheck[] {
  const { provider, prompt } = harness;
  const name = provider.name;
  const generate = (overrides: LLMGenerateOptions = {}): Promise<LLMResponse> =>
    provider.generate(prompt, { ...BASE_OPTIONS, ...overrides });

  return [
    {
      name: 'declares a complete capability set',
      run: async () => {
        harness.reset();
        if (!isNonEmptyString(provider.name)) {
          fail(name, 'provider.name must be a non-empty string');
        }
        const capabilities = provider.capabilities;
        if (typeof capabilities !== 'object' || capabilities === null) {
          fail(name, 'capabilities must be an object');
        }
        if (!isPositiveInteger(capabilities.maxContextTokens)) {
          fail(name, 'capabilities.maxContextTokens must be a positive integer');
        }
        for (const flag of CAPABILITY_FLAGS) {
          if (typeof capabilities[flag] !== 'boolean') {
            fail(name, `capabilities.${flag} must be a boolean`);
          }
        }
      },
    },
    {
      name: 'reports availability as a boolean',
      run: async () => {
        harness.reset();
        const available = await provider.isAvailable();
        if (typeof available !== 'boolean') {
          fail(name, 'isAvailable() must resolve to a boolean');
        }
        if (available !== true) {
          fail(name, 'a configured provider must report isAvailable() === true');
        }
        if ((await provider.isAvailable()) !== available) {
          fail(name, 'isAvailable() must be stable across calls');
        }
        if (harness.unavailable !== null) {
          const withoutCredentials = await harness.unavailable.isAvailable();
          if (withoutCredentials !== false) {
            fail(name, 'an unconfigured provider must report isAvailable() === false');
          }
        }
      },
    },
    {
      name: 'generates a complete response',
      run: async () => {
        harness.reset();
        harness.script({ kind: 'text', text: '  #order.amount > 1000  ' });
        const response = await generate();
        if (response.text !== '#order.amount > 1000') {
          fail(name, `generate() must trim the model output, got '${response.text}'`);
        }
        if (response.providerName !== name) {
          fail(name, `response.providerName must be '${name}'`);
        }
        if (!isNonEmptyString(response.model)) {
          fail(name, 'response.model must be a non-empty string');
        }
        if (!isNonNegativeNumber(response.latencyMs)) {
          fail(name, 'response.latencyMs must be a non-negative number');
        }
        for (const field of USAGE_FIELDS) {
          if (!isNonNegativeNumber(response.usage[field])) {
            fail(name, `response.usage.${field} must be a non-negative number`);
          }
        }
        if (!FINISH_REASONS.includes(response.finishReason)) {
          fail(name, `response.finishReason must be one of ${FINISH_REASONS.join('/')}`);
        }
        if (harness.callCount() !== 1) {
          fail(name, `generate() must issue one backend request, got ${harness.callCount()}`);
        }
      },
    },
    {
      name: 'retries a transient failure and succeeds',
      run: async () => {
        harness.reset();
        harness.script({ kind: 'error', message: 'temporary outage', transient: true });
        harness.script({ kind: 'text', text: '#amount > 1' });
        const response = await generate({ maxRetries: 2, retryDelayMs: 1 });
        if (response.text !== '#amount > 1') {
          fail(name, 'a retried request must return the successful response');
        }
        if (harness.callCount() !== 2) {
          fail(name, `a retried request must reach the backend twice, got ${harness.callCount()}`);
        }
      },
    },
    {
      name: 'stops after maxRetries',
      run: async () => {
        harness.reset();
        for (let attempt = 0; attempt < 3; attempt += 1) {
          harness.script({ kind: 'error', message: 'temporary outage', transient: true });
        }
        await expectRejection(name, generate({ maxRetries: 2, retryDelayMs: 1 }));
        if (harness.callCount() !== 3) {
          fail(name, `maxRetries: 2 must issue three requests, got ${harness.callCount()}`);
        }
      },
    },
    {
      name: 'does not expose credentials in errors',
      run: async () => {
        harness.reset();
        harness.script({
          kind: 'error',
          message: `rejected credentials: ${harness.secrets.join(' ')}`,
          transient: false,
        });
        const error = await expectRejection(name, generate());
        for (const secret of harness.secrets) {
          if (error.message.includes(secret)) {
            fail(name, 'error message must not include a configured credential');
          }
        }
      },
    },
    {
      name: 'honours the timeout',
      run: async () => {
        harness.reset();
        harness.script({ kind: 'hang' });
        const startedAt = Date.now();
        const error = await expectRejection(name, generate({ timeout: 40 }));
        const elapsed = Date.now() - startedAt;
        if (elapsed > 2000) {
          fail(name, `timeout must abort promptly, took ${elapsed}ms`);
        }
        if (!/timeout|timed out|abort/i.test(error.message)) {
          fail(name, `timeout error must explain the timeout, got '${error.message}'`);
        }
      },
    },
    {
      name: 'streams cumulative chunks ending with done',
      run: async () => {
        harness.reset();
        harness.script({ kind: 'text', text: '#order.amount > 1000' });
        const chunks = await collectStream(provider, prompt, { ...BASE_OPTIONS, timeout: 5000 });
        if (chunks.length === 0) fail(name, 'generateStream must yield at least one chunk');
        let accumulated = '';
        for (let index = 0; index < chunks.length; index += 1) {
          const chunk = chunks[index]!;
          accumulated += chunk.delta;
          if (chunk.accumulated !== accumulated) {
            fail(name, 'chunk.accumulated must equal the concatenation of deltas');
          }
          const isLast = index === chunks.length - 1;
          if (isLast && !chunk.done) fail(name, 'the final chunk must set done');
          if (!isLast && chunk.done) fail(name, 'only the final chunk may set done');
        }
        if (accumulated !== '#order.amount > 1000') {
          fail(name, `streamed text must match the model output, got '${accumulated}'`);
        }
      },
    },
    {
      name: 'rejects a failed stream without exposing credentials',
      run: async () => {
        harness.reset();
        harness.script({
          kind: 'error',
          message: `stream rejected: ${harness.secrets.join(' ')}`,
          transient: false,
        });
        const error = await expectRejection(name, collectStream(provider, prompt, BASE_OPTIONS));
        for (const secret of harness.secrets) {
          if (error.message.includes(secret)) {
            fail(name, 'stream errors must not include a configured credential');
          }
        }
      },
    },
  ];
}
