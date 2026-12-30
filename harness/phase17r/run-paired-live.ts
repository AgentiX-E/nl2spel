/**
 * Phase 17R — recall-path paired live evaluation (gated, opt-in).
 *
 * Pre-registered protocol: see `phase17r-protocol.ts` and the "Phase 17R"
 * section of README.md. In short:
 *
 *   1. Preflight (offline, zero calls): every candidate query reaches the LLM
 *      layer, every reference expression is valid under the flat-variable
 *      schema and distinguishable on the fixed evaluation rows, priming
 *      produces a recallable field-code mapping, and the worst-case budget
 *      stays under the CNY 10 hard cap.
 *   2. Pilot (one call per candidate): the engine validates the initial output
 *      with correction disabled; candidates whose initial output fails
 *      validation AND is not repaired by AutoFix form the challenge set.
 *   3. Main trial (selected candidates x 2 repetitions x 2 arms): arm A is a
 *      plain engine with a read-only observer hook; arm B adds the Microglia
 *      host adapter over a freshly cloned, identically primed memory store.
 *      Both arms use the same provider instance, model, provider settings,
 *      prompt builder and ordering.
 *   4. Analysis: paired accuracy / validity deltas with a deterministic
 *      bootstrap 95% CI and exact McNemar p-value, token usage and cost.
 *
 * Usage:
 *   node --import ./resolve-hooks.mjs run-paired-live.ts [--output FILE]
 *   node --import ./resolve-hooks.mjs run-paired-live.ts --smoke
 *   node --import ./resolve-hooks.mjs run-paired-live.ts --dry-run
 *
 * Live mode requires DEEPSEEK_API_KEY in the environment; the key is never
 * logged, written or committed. Without it the script exits with code 2 and
 * makes no call. `--smoke` replaces the provider with a deterministic local
 * provider and makes no network call. `--dry-run` runs only the offline
 * preflight and exits.
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NL2SpelEngine, PromptBuilder, ValidationPipeline } from '@agentix-e/nl2spel';
import type {
  ContextSchema,
  ExtensionConfig,
  ExtensionDiagnostic,
  GenerationEvent,
  GenerationHooks,
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
} from '@agentix-e/nl2spel';
import { OpenAICompatibleProvider } from '@agentix-e/nl2spel-openai';
import { openMicroglia } from '@agentix-e/microglia';
import type { Microglia } from '@agentix-e/microglia';
import { EmbeddedMemory } from '@agentix-e/microglia/memory';
import { JsonlJournal } from '@agentix-e/microglia/memory/node';
import { createMicrogliaAdapter } from '../phase17/adapter.ts';
import {
  CANDIDATE_POOL,
  DEFAULT_MODEL,
  EVALUATION_ROWS,
  HARD_CAP_CNY,
  MAX_CALLS,
  MAX_CORRECTION_ATTEMPTS,
  MIN_CHALLENGE_SET,
  PREFLIGHT_EXTRA_PROMPT_TOKENS,
  PRIMING,
  PROTOCOL_VERSION,
  REPETITIONS,
  TASK_TYPE,
  TICKET_SCHEMA,
  checkSemanticEquivalence,
  costBoundForPrompt,
  costBoundForTokens,
  costBoundForUsage,
  estimateTokensConservative,
  evaluateTruthVector,
  normalizeExpression,
  pairedBinaryStats,
  worstCaseCallCount,
} from './phase17r-protocol.ts';
import type { Candidate } from './phase17r-protocol.ts';

const HARNESS_DIR = dirname(fileURLToPath(import.meta.url));
const NL2SPEL_ROOT = resolve(process.env.NL2SPEL_ROOT ?? '/workspace/nl2spel');
const MICROGLIA_ROOT = resolve(process.env.MICROGLIA_ROOT ?? '/workspace/microglia');
const OUTCOME_REFERENCE_SET = new Set([
  'NL2SPEL_UNCONVERTIBLE_CLAUSE',
  'NL2SPEL_OFFLINE_UNMATCHED',
  'NL2SPEL_NO_PROVIDER',
]);

/** Deterministic arm-A correction used by `--smoke` (valid, always false). */
const SMOKE_WRONG = '#f01 < 0';
/** Deterministic initial answer used by `--smoke` (undeclared root field). */
const SMOKE_INITIAL = "#ticket.status == 'open'";

// ------------------------------------------------------------
// CLI
// ------------------------------------------------------------

interface CliOptions {
  readonly smoke: boolean;
  readonly dryRun: boolean;
  readonly output: string | null;
  readonly model: string;
}

function parseArgs(argv: string[]): CliOptions {
  let smoke = false;
  let dryRun = false;
  let output: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--smoke') smoke = true;
    else if (arg === '--dry-run') dryRun = true;
    else if (arg === '--output') {
      const next = argv[i + 1];
      if (next === undefined) throw new Error('--output requires a file path');
      output = resolve(next);
      i += 1;
    } else throw new Error(`Unknown argument: ${String(arg)}`);
  }
  const model = process.env.NL2SPEL_PAIRED_MODEL ?? DEFAULT_MODEL;
  return {
    smoke,
    dryRun,
    output: output ?? (smoke || dryRun ? null : join(HARNESS_DIR, 'paired-results.json')),
    model,
  };
}

function gitHead(root: string): string {
  return execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

// ------------------------------------------------------------
// Errors and shared helpers
// ------------------------------------------------------------

class BudgetAbortError extends Error {
  public readonly reason: string;

  public constructor(reason: string) {
    super(`Budget guard stopped the trial: ${reason}`);
    this.name = 'BudgetAbortError';
    this.reason = reason;
  }
}

function errorInfo(error: unknown): { name: string; message: string; code?: string } {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    return {
      name: error.name,
      message: error.message,
      ...(typeof code === 'string' ? { code } : {}),
    };
  }
  return { name: 'Error', message: String(error) };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Preflight/assertion failed: ${message}`);
}

interface Observer extends GenerationHooks {
  readonly events: GenerationEvent[];
}

function createObserver(): Observer {
  const events: GenerationEvent[] = [];
  return {
    name: 'phase17r-observer',
    events,
    onEvent(event) {
      events.push(event);
    },
  };
}

function latestRequestId(events: readonly GenerationEvent[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event !== undefined) return event.requestId;
  }
  return undefined;
}

function validationEvents(
  events: readonly GenerationEvent[],
  origin: 'initial' | 'correction',
): Array<Extract<GenerationEvent, { type: 'validation.completed' }>> {
  return events.filter(
    (event): event is Extract<GenerationEvent, { type: 'validation.completed' }> =>
      event.type === 'validation.completed' && event.origin === origin,
  );
}

function errorCodesOf(
  event: Extract<GenerationEvent, { type: 'validation.completed' }> | undefined,
): string[] {
  return event === undefined ? [] : event.result.errors.map((error) => error.code);
}

// ------------------------------------------------------------
// Budget-guarded provider
// ------------------------------------------------------------

interface ProviderSnapshot {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly actualCostBoundCny: number;
  readonly reservedCostBoundCny: number;
}

class BudgetedProvider implements LLMProvider {
  public readonly name: string;
  public readonly capabilities: LLMProvider['capabilities'];

  private readonly inner: LLMProvider;
  public calls = 0;
  public inputTokens = 0;
  public outputTokens = 0;
  public actualCostBoundCny = 0;
  public reservedCostBoundCny = 0;
  public abortedReason: string | null = null;

  public constructor(inner: LLMProvider) {
    this.inner = inner;
    this.name = inner.name;
    this.capabilities = inner.capabilities;
  }

  public async isAvailable(): Promise<boolean> {
    return this.inner.isAvailable();
  }

  public snapshot(): ProviderSnapshot {
    return {
      calls: this.calls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      actualCostBoundCny: this.actualCostBoundCny,
      reservedCostBoundCny: this.reservedCostBoundCny,
    };
  }

  public async generate(prompt: LLMPrompt, options?: LLMGenerateOptions): Promise<LLMResponse> {
    if (this.abortedReason !== null) {
      throw new BudgetAbortError(this.abortedReason);
    }
    if (this.calls + 1 > MAX_CALLS) {
      this.abortedReason = `call ceiling of ${MAX_CALLS} calls reached`;
      throw new BudgetAbortError(this.abortedReason);
    }
    const reserve = costBoundForPrompt(prompt);
    if (this.reservedCostBoundCny + reserve > HARD_CAP_CNY) {
      this.abortedReason = `hard cap of CNY ${HARD_CAP_CNY} would be exceeded`;
      throw new BudgetAbortError(this.abortedReason);
    }
    this.reservedCostBoundCny += reserve;
    this.calls += 1;
    const response = await this.inner.generate(prompt, options);
    const promptTokens = response.usage?.promptTokens ?? 0;
    const completionTokens = response.usage?.completionTokens ?? 0;
    this.inputTokens += promptTokens;
    this.outputTokens += completionTokens;
    this.actualCostBoundCny += costBoundForUsage(promptTokens, completionTokens);
    return response;
  }
}

// ------------------------------------------------------------
// Smoke provider (deterministic, no network)
// ------------------------------------------------------------

function smokeResponse(text: string): LLMResponse {
  return {
    text,
    model: 'smoke-model',
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    latencyMs: 1,
    finishReason: 'stop',
    providerName: 'smoke',
  };
}

function extractUserInput(promptText: string): string | null {
  const match = /## User Input\n([\s\S]*?)\n\n## SpEL Expression/.exec(promptText);
  return match?.[1]?.trim() ?? null;
}

class SmokeProvider implements LLMProvider {
  public readonly name = 'smoke';
  public readonly capabilities = {
    maxContextTokens: 64000,
    supportsGrammarConstraint: false,
    supportsStreaming: false,
    supportsStructuredOutput: false,
    offlineAvailable: false,
  } as const;
  private readonly referenceByQuery: ReadonlyMap<string, string>;

  public constructor() {
    this.referenceByQuery = new Map(
      CANDIDATE_POOL.map((candidate) => [candidate.query, candidate.reference]),
    );
  }

  public async isAvailable(): Promise<boolean> {
    return true;
  }

  public async generate(prompt: LLMPrompt): Promise<LLMResponse> {
    const isCorrection = prompt.user.includes('The previous generated expression was INVALID');
    if (!isCorrection) {
      return smokeResponse(SMOKE_INITIAL);
    }
    if (prompt.user.includes('<microglia-untrusted-reference')) {
      const query = extractUserInput(prompt.user);
      const reference = query === null ? undefined : this.referenceByQuery.get(query);
      return smokeResponse(reference ?? SMOKE_WRONG);
    }
    return smokeResponse(SMOKE_WRONG);
  }
}

// ------------------------------------------------------------
// Priming and store cloning
// ------------------------------------------------------------

interface PrimingResult {
  readonly distilled: unknown;
  readonly recallIdsByCandidate: Record<string, number>;
}

async function createPrimedStore(baseDir: string): Promise<PrimingResult> {
  const store = await EmbeddedMemory.open(new JsonlJournal({ dir: baseDir }));
  const mg = await openMicroglia({ app: 'nl2spel-phase17r', namespace: 'nl2spel', store });
  try {
    for (let i = 0; i < PRIMING.clarificationTasks; i += 1) {
      const task = mg.openTask({
        taskId: `phase17r-prime-clarify-${i + 1}`,
        taskType: TASK_TYPE,
      });
      const run = task.begin({ attempt: 1, input: { query: `synthetic clarification ${i + 1}` } });
      await run.complete('clarified', { valid: true });
      await run.clarify(PRIMING.clarificationQuestion, PRIMING.clarificationAnswer);
      await task.complete({ status: 'accepted' });
    }
    for (let i = 0; i < PRIMING.outcomeTasks; i += 1) {
      const task = mg.openTask({
        taskId: `phase17r-prime-outcome-${i + 1}`,
        taskType: TASK_TYPE,
      });
      const run = task.begin({ attempt: 1, input: { query: `synthetic failure task ${i + 1}` } });
      await run.complete('invalid expression', { valid: false });
      await run.outcome(false, PRIMING.outcomeCode);
      await task.complete({ status: 'abandoned', reasonCode: PRIMING.outcomeCode });
    }
    const distilled = await mg.distill();
    const recallIdsByCandidate: Record<string, number> = {};
    for (const candidate of CANDIDATE_POOL) {
      const pack = await mg.recall({ task: TASK_TYPE, text: candidate.query, scope: {} });
      recallIdsByCandidate[candidate.id] = pack.ids.length;
      assert(pack.ids.length > 0, `primed memory returned an empty pack for ${candidate.id}`);
      assert(
        pack.rendered.includes(PRIMING.clarificationAnswer),
        `primed recall for ${candidate.id} does not contain the field-code mapping`,
      );
    }
    return { distilled, recallIdsByCandidate };
  } finally {
    await mg.close();
  }
}

async function withClonedStore<T>(baseDir: string, fn: (mg: Microglia) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'nl2spel-phase17r-run-'));
  try {
    await cp(baseDir, dir, { recursive: true });
    const store = await EmbeddedMemory.open(new JsonlJournal({ dir }));
    const mg = await openMicroglia({ app: 'nl2spel-phase17r', namespace: 'nl2spel', store });
    try {
      return await fn(mg);
    } finally {
      try {
        await mg.close();
      } catch {
        // Cleanup must not mask a run result.
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------
// Preflight
// ------------------------------------------------------------

interface PreflightResult {
  readonly maxPromptTokens: number;
  readonly worstCaseCalls: number;
  readonly worstCaseCostBoundCny: number;
  readonly perCallBoundCny: number;
  readonly priming: PrimingResult;
  readonly baseDir: string;
}

async function checkPreflight(): Promise<PreflightResult> {
  const pipeline = new ValidationPipeline();
  const seenVectors = new Map<string, string>();
  const promptBuilder = new PromptBuilder();
  let maxPromptTokens = 0;

  // Smoke fixtures must behave as the smoke assertions expect.
  assert((await pipeline.validate(SMOKE_WRONG, TICKET_SCHEMA)).valid, 'smoke wrong is invalid');
  assert(
    !(await pipeline.validate(SMOKE_INITIAL, TICKET_SCHEMA)).valid,
    'smoke initial answer should be invalid',
  );
  const smokeWrongVector = evaluateTruthVector(SMOKE_WRONG);

  for (const candidate of CANDIDATE_POOL) {
    const referenceCheck = await pipeline.validate(candidate.reference, TICKET_SCHEMA);
    assert(
      referenceCheck.valid,
      `reference for ${candidate.id} is not valid: ${JSON.stringify(referenceCheck.errors)}`,
    );
    const vector = evaluateTruthVector(candidate.reference);
    const trueCount = vector.filter(Boolean).length;
    assert(
      trueCount > 0 && trueCount < vector.length,
      `reference for ${candidate.id} is constant on the evaluation rows`,
    );
    assert(
      !smokeWrongVector.every((value, index) => value === vector[index]),
      `reference for ${candidate.id} matches the smoke wrong vector`,
    );
    const key = vector.map((value) => (value ? '1' : '0')).join('');
    const duplicate = seenVectors.get(key);
    assert(
      duplicate === undefined,
      `reference for ${candidate.id} has the same truth vector as ${String(duplicate)}`,
    );
    seenVectors.set(key, candidate.id);

    // Real router path (not offlineOnly): a counting provider must be called.
    let providerCalls = 0;
    const stub: LLMProvider = {
      name: 'route-probe',
      capabilities: {
        maxContextTokens: 64000,
        supportsGrammarConstraint: false,
        supportsStreaming: false,
        supportsStructuredOutput: false,
        offlineAvailable: false,
      },
      async isAvailable() {
        return true;
      },
      async generate() {
        providerCalls += 1;
        return smokeResponse(SMOKE_INITIAL);
      },
    };
    const engine = new NL2SpelEngine({ enableSelfCorrection: false });
    engine.registerProvider(stub);
    try {
      await engine.generate(candidate.query, { contextSchema: TICKET_SCHEMA });
    } catch {
      // A thrown error still means the LLM layer was reached when the provider
      // was called; the assertion below is the routing criterion.
    }
    assert(
      providerCalls === 1,
      `${candidate.id} does not reach the LLM layer (calls=${providerCalls})`,
    );

    const prompt = promptBuilder.build(candidate.query, TICKET_SCHEMA, {});
    maxPromptTokens = Math.max(
      maxPromptTokens,
      estimateTokensConservative(`${prompt.system}\n${prompt.user}`),
    );
  }

  const perCallBoundCny = costBoundForTokens(maxPromptTokens + PREFLIGHT_EXTRA_PROMPT_TOKENS);
  const worstCaseCalls = worstCaseCallCount(CANDIDATE_POOL.length);
  const worstCaseCostBoundCny = perCallBoundCny * worstCaseCalls;
  assert(
    worstCaseCalls <= MAX_CALLS,
    `worst-case call count ${worstCaseCalls} exceeds ${MAX_CALLS}`,
  );
  assert(
    worstCaseCostBoundCny <= HARD_CAP_CNY,
    `worst-case cost bound CNY ${worstCaseCostBoundCny.toFixed(2)} exceeds cap CNY ${HARD_CAP_CNY}`,
  );

  const baseDir = await mkdtemp(join(tmpdir(), 'nl2spel-phase17r-base-'));
  try {
    const priming = await createPrimedStore(baseDir);
    return {
      maxPromptTokens,
      worstCaseCalls,
      worstCaseCostBoundCny,
      perCallBoundCny,
      priming,
      baseDir,
    };
  } catch (error) {
    await rm(baseDir, { recursive: true, force: true });
    throw error;
  }
}

// ------------------------------------------------------------
// Pilot
// ------------------------------------------------------------

interface PilotRecord {
  readonly id: string;
  readonly query: string;
  readonly reference: string;
  readonly initialExpression: string | null;
  readonly initialValid: boolean | null;
  readonly initialErrorCodes: readonly string[];
  readonly autoFixSufficient: boolean;
  readonly eligible: boolean;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costBoundCny: number;
}

async function runPilot(provider: BudgetedProvider): Promise<PilotRecord[]> {
  const records: PilotRecord[] = [];
  for (const candidate of CANDIDATE_POOL) {
    const before = provider.snapshot();
    const observer = createObserver();
    const engine = new NL2SpelEngine({
      maxCorrectionAttempts: 0,
      extensions: { hooks: [observer] },
    });
    engine.registerProvider(provider);
    let runError: { name: string; message: string; code?: string } | null = null;
    try {
      await engine.generate(candidate.query, { contextSchema: TICKET_SCHEMA });
    } catch (error) {
      runError = errorInfo(error);
    }
    if (provider.abortedReason !== null) {
      throw new BudgetAbortError(provider.abortedReason);
    }
    if (runError !== null) {
      throw new Error(
        `Pilot generation failed for ${candidate.id}: ${runError.code ?? runError.name}: ${runError.message}`,
      );
    }
    const initialChecks = validationEvents(observer.events, 'initial');
    const first = initialChecks[0];
    const autoFixSufficient = initialChecks.some((check) => check.result.valid);
    const initialValid = first === undefined ? null : first.result.valid;
    const eligible = first !== undefined && initialValid === false && !autoFixSufficient;
    const after = provider.snapshot();
    records.push({
      id: candidate.id,
      query: candidate.query,
      reference: candidate.reference,
      initialExpression: first?.expression ?? null,
      initialValid,
      initialErrorCodes: errorCodesOf(first),
      autoFixSufficient,
      eligible,
      calls: after.calls - before.calls,
      inputTokens: after.inputTokens - before.inputTokens,
      outputTokens: after.outputTokens - before.outputTokens,
      costBoundCny: after.actualCostBoundCny - before.actualCostBoundCny,
    });
  }
  return records;
}

// ------------------------------------------------------------
// Main trial
// ------------------------------------------------------------

interface RunRecord {
  readonly repetition: number;
  readonly arm: 'A' | 'B';
  readonly queryId: string;
  readonly query: string;
  readonly reference: string;
  readonly expression: string | null;
  readonly error: { name: string; message: string; code?: string } | null;
  readonly semanticCorrect: boolean;
  readonly exactMatch: boolean;
  readonly finalValid: boolean;
  readonly initialValid: boolean | null;
  readonly initialErrorCodes: readonly string[];
  readonly correctionAttempts: number;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costBoundCny: number;
  readonly injections: number;
  readonly injectionPackHashes: readonly string[];
  readonly diagnostics: readonly string[];
  readonly latencyMs: number | null;
}

interface RunOutcome {
  readonly expression: string | null;
  readonly error: { name: string; message: string; code?: string } | null;
  readonly events: readonly GenerationEvent[];
  readonly diagnostics: readonly string[];
  readonly injections: readonly { packHash: string; packSize: number }[];
  readonly latencyMs: number | null;
}

async function executeArmA(candidate: Candidate, provider: BudgetedProvider): Promise<RunOutcome> {
  const observer = createObserver();
  const engine = new NL2SpelEngine({
    maxCorrectionAttempts: MAX_CORRECTION_ATTEMPTS,
    extensions: { hooks: [observer] },
  });
  engine.registerProvider(provider);
  return generateAndCollect(engine, candidate, observer);
}

async function executeArmB(
  candidate: Candidate,
  provider: BudgetedProvider,
  baseDir: string,
): Promise<RunOutcome> {
  return withClonedStore(baseDir, async (mg) => {
    const adapter = createMicrogliaAdapter({ microglia: mg });
    const observer = createObserver();
    const diagnostics: ExtensionDiagnostic[] = [];
    const extensions: ExtensionConfig = {
      hooks: [observer, adapter],
      promptEnrichers: adapter.extensions.promptEnrichers,
      llmMiddleware: adapter.extensions.llmMiddleware,
      onDiagnostic: (diagnostic) => {
        diagnostics.push(diagnostic);
        adapter.extensions.onDiagnostic?.(diagnostic);
      },
    };
    const engine = new NL2SpelEngine({
      maxCorrectionAttempts: MAX_CORRECTION_ATTEMPTS,
      extensions,
    });
    engine.registerProvider(provider);
    const outcome = await generateAndCollect(engine, candidate, observer);
    const requestId = latestRequestId(observer.events);
    const snapshot = requestId === undefined ? undefined : adapter.snapshot(requestId);
    const injections = (snapshot?.injections ?? []).map((injection) => ({
      packHash: injection.packHash,
      packSize: injection.packSize,
    }));
    return {
      ...outcome,
      diagnostics: [
        ...outcome.diagnostics,
        ...diagnostics.map((d) => `${d.kind}:${d.name}:${d.message}`),
        ...adapter.diagnostics.map((d) => `${d.kind}:${d.name}:${d.message}`),
      ],
      injections,
    };
  });
}

async function generateAndCollect(
  engine: NL2SpelEngine,
  candidate: Candidate,
  observer: Observer,
): Promise<RunOutcome> {
  const startedAt = Date.now();
  let expression: string | null = null;
  let error: { name: string; message: string; code?: string } | null = null;
  try {
    const result = await engine.generate(candidate.query, { contextSchema: TICKET_SCHEMA });
    expression = result.expression.trim();
  } catch (caught) {
    error = errorInfo(caught);
  }
  return {
    expression,
    error,
    events: [...observer.events],
    diagnostics: [],
    injections: [],
    latencyMs: Date.now() - startedAt,
  };
}

async function runMain(
  provider: BudgetedProvider,
  selected: readonly Candidate[],
  baseDir: string,
): Promise<RunRecord[]> {
  const pipeline = new ValidationPipeline();
  const records: RunRecord[] = [];
  for (let repetition = 1; repetition <= REPETITIONS; repetition += 1) {
    for (let index = 0; index < selected.length; index += 1) {
      const candidate = selected[index];
      if (candidate === undefined) continue;
      const order: Array<'A' | 'B'> = (index + repetition) % 2 === 0 ? ['A', 'B'] : ['B', 'A'];
      for (const arm of order) {
        const before = provider.snapshot();
        const outcome =
          arm === 'A'
            ? await executeArmA(candidate, provider)
            : await executeArmB(candidate, provider, baseDir);
        if (provider.abortedReason !== null) {
          throw new BudgetAbortError(provider.abortedReason);
        }
        const after = provider.snapshot();
        const initialChecks = validationEvents(outcome.events, 'initial');
        const initialValid = initialChecks[0]?.result.valid ?? null;
        const correctionAttempts = outcome.events.filter(
          (event) => event.type === 'llm.call' && event.attempt >= 1,
        ).length;
        let finalValid = false;
        if (outcome.expression !== null) {
          const check = await pipeline.validate(outcome.expression, TICKET_SCHEMA);
          finalValid = check.valid;
        }
        const semantic =
          outcome.expression === null
            ? { evaluated: false, matches: false }
            : checkSemanticEquivalence(outcome.expression, candidate.reference);
        const exactMatch =
          outcome.expression !== null &&
          normalizeExpression(outcome.expression) === normalizeExpression(candidate.reference);
        records.push({
          repetition,
          arm,
          queryId: candidate.id,
          query: candidate.query,
          reference: candidate.reference,
          expression: outcome.expression,
          error: outcome.error,
          semanticCorrect: semantic.matches,
          exactMatch,
          finalValid,
          initialValid,
          initialErrorCodes: errorCodesOf(initialChecks[0]),
          correctionAttempts,
          calls: after.calls - before.calls,
          inputTokens: after.inputTokens - before.inputTokens,
          outputTokens: after.outputTokens - before.outputTokens,
          costBoundCny: after.actualCostBoundCny - before.actualCostBoundCny,
          injections: outcome.injections.length,
          injectionPackHashes: outcome.injections.map((injection) => injection.packHash),
          diagnostics: outcome.diagnostics,
          latencyMs: outcome.latencyMs,
        });
      }
    }
  }
  return records;
}

// ------------------------------------------------------------
// Analysis
// ------------------------------------------------------------

function rate(values: readonly boolean[]): number {
  return values.length === 0 ? 0 : values.filter(Boolean).length / values.length;
}

function errorCodeCounts(records: readonly RunRecord[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const record of records) {
    for (const code of record.initialErrorCodes) {
      counts[code] = (counts[code] ?? 0) + 1;
    }
  }
  return counts;
}

function analyze(records: readonly RunRecord[]): Record<string, unknown> {
  const byKey = new Map<string, { a?: RunRecord; b?: RunRecord }>();
  for (const record of records) {
    const key = `${record.repetition}:${record.queryId}`;
    const pair = byKey.get(key) ?? {};
    if (record.arm === 'A') pair.a = record;
    else pair.b = record;
    byKey.set(key, pair);
  }
  const pairs = [...byKey.values()].filter(
    (pair): pair is { a: RunRecord; b: RunRecord } => pair.a !== undefined && pair.b !== undefined,
  );
  const binary = (pick: (record: RunRecord) => boolean) =>
    pairedBinaryStats(pairs.map((pair) => ({ a: pick(pair.a), b: pick(pair.b) })));

  const armRuns = (arm: 'A' | 'B') => records.filter((record) => record.arm === arm);
  const summarizeTokens = (arm: 'A' | 'B') => {
    const runs = armRuns(arm);
    return {
      inputTokens: runs.reduce((total, run) => total + run.inputTokens, 0),
      outputTokens: runs.reduce((total, run) => total + run.outputTokens, 0),
      costBoundCny: runs.reduce((total, run) => total + run.costBoundCny, 0),
    };
  };
  const failures = (arm: 'A' | 'B') => {
    const runs = armRuns(arm);
    const failed = runs.filter((run) => run.error !== null);
    return {
      failedRuns: failed.length,
      refusalRuns: failed.filter(
        (run) => run.error?.code !== undefined && OUTCOME_REFERENCE_SET.has(run.error.code),
      ).length,
      errorCodes: failed.reduce<Record<string, number>>((counts, run) => {
        const code = run.error?.code ?? run.error?.name ?? 'unknown';
        counts[code] = (counts[code] ?? 0) + 1;
        return counts;
      }, {}),
    };
  };
  const injections = armRuns('B').filter((run) => run.injections > 0);
  const accuracy = binary((record) => record.semanticCorrect);
  const finalValid = binary((record) => record.finalValid);
  const exactMatch = binary((record) => record.exactMatch);
  const acceptedPositive = accuracy.delta > 0 && accuracy.ci95[0] > 0;

  return {
    pairs: pairs.length,
    accuracy,
    exactMatch,
    finalValid,
    initialInvalidRate: {
      a: rate(armRuns('A').map((run) => run.initialValid === false)),
      b: rate(armRuns('B').map((run) => run.initialValid === false)),
    },
    initialErrorCodes: {
      a: errorCodeCounts(armRuns('A')),
      b: errorCodeCounts(armRuns('B')),
    },
    correctionAttempts: {
      a: armRuns('A').reduce((total, run) => total + run.correctionAttempts, 0),
      b: armRuns('B').reduce((total, run) => total + run.correctionAttempts, 0),
    },
    failures: { a: failures('A'), b: failures('B') },
    tokens: { a: summarizeTokens('A'), b: summarizeTokens('B') },
    injections: {
      armBRunsWithInjection: injections.length,
      armBRuns: armRuns('B').length,
      totalInjections: injections.reduce((total, run) => total + run.injections, 0),
      packHashes: [...new Set(injections.flatMap((run) => run.injectionPackHashes))],
    },
    gate: {
      rule: 'Any default-on change requires a positive primary result: semantic accuracy delta (B - A) > 0 with the lower bound of its 95% bootstrap CI > 0. Otherwise the harness stays opt-in.',
      acceptedPositive,
      decision: acceptedPositive ? 'positive_primary' : 'not_accepted',
    },
  };
}

// ------------------------------------------------------------
// Output + main
// ------------------------------------------------------------

interface OutputFile {
  readonly harness: string;
  readonly phase: string;
  readonly protocolVersion: string;
  readonly generatedAt: string;
  readonly mode: 'live' | 'smoke';
  readonly model: string;
  readonly provider: string;
  readonly node: string;
  readonly pinned: Record<string, string>;
  readonly budget: Record<string, unknown>;
  readonly status: string;
  readonly protocol: Record<string, unknown>;
  readonly pilot: Record<string, unknown>;
  readonly main: Record<string, unknown>;
  readonly summary: Record<string, unknown>;
  readonly note: string;
}

async function run(cli: CliOptions): Promise<{ exitCode: number; output: OutputFile | null }> {
  const startedAt = new Date().toISOString();
  const preflight = await checkPreflight();
  const providerKind = cli.smoke ? 'smoke' : 'deepseek';
  const providerLabel = cli.smoke ? 'smoke' : 'openai-compatible:deepseek';

  console.log(
    `Preflight OK: ${CANDIDATE_POOL.length} candidates (all LLM-route), 19 evaluation rows, ${Object.keys(preflight.priming.recallIdsByCandidate).length} primed recalls contain the field-code mapping.`,
  );
  console.log(
    `Budget preflight: max initial prompt ${preflight.maxPromptTokens} tokens, per-call bound CNY ${preflight.perCallBoundCny.toFixed(4)}, worst-case ${preflight.worstCaseCalls} calls = CNY ${preflight.worstCaseCostBoundCny.toFixed(2)} (hard cap CNY ${HARD_CAP_CNY}).`,
  );

  try {
    if (cli.dryRun) {
      console.log('DRY RUN: preflight complete; no provider call made.');
      return { exitCode: 0, output: null };
    }

    const liveApiKey = process.env.DEEPSEEK_API_KEY ?? '';
    if (!cli.smoke && liveApiKey.length === 0) {
      console.error(
        'SKIPPED: DEEPSEEK_API_KEY is not set; no live calls were made and no budget was spent.',
      );
      return { exitCode: 2, output: null };
    }

    const inner: LLMProvider = cli.smoke
      ? new SmokeProvider()
      : new OpenAICompatibleProvider({
          provider: 'deepseek',
          model: cli.model,
          apiKey: liveApiKey,
        });
    const budgeted = new BudgetedProvider(inner);
    if (!(await budgeted.isAvailable())) {
      console.error('SKIPPED: provider reports unavailable; no live calls were made.');
      return { exitCode: 2, output: null };
    }

    const spend = (stats: ProviderSnapshot): Record<string, unknown> => ({
      calls: stats.calls,
      inputTokens: stats.inputTokens,
      outputTokens: stats.outputTokens,
      actualCostBoundCny: stats.actualCostBoundCny,
      reservedCostBoundCny: stats.reservedCostBoundCny,
    });

    const baseOutput: Omit<OutputFile, 'status' | 'pilot' | 'main' | 'summary' | 'budget'> = {
      harness: 'microglia-host-adapter',
      phase: 'Phase 17R (recall-path paired live evaluation)',
      protocolVersion: PROTOCOL_VERSION,
      generatedAt: startedAt,
      mode: cli.smoke ? 'smoke' : 'live',
      model: cli.smoke ? 'smoke-model' : cli.model,
      provider: providerKind,
      node: process.version,
      pinned: {
        nl2spel: gitHead(NL2SPEL_ROOT),
        microglia: gitHead(MICROGLIA_ROOT),
      },
      protocol: {
        candidatePool: CANDIDATE_POOL.length,
        evaluationRows: EVALUATION_ROWS.length,
        repetitions: REPETITIONS,
        maxCorrectionAttempts: MAX_CORRECTION_ATTEMPTS,
        minChallengeSet: MIN_CHALLENGE_SET,
        priming: PRIMING,
        arms: {
          A: 'plain NL2SpelEngine with a read-only observer hook',
          B: 'same engine with MicrogliaAdapter over a freshly cloned primed store, recall-after-failure prompt enrichment',
        },
        scoring: {
          primary: 'semantic equivalence on the 19 fixed rows (boolean truth vector equality)',
          secondary:
            'pre-registered exact match (trim/collapse whitespace), final validation validity',
          statistics:
            'paired bootstrap 95% CI (10000 resamples, seed 17100), exact McNemar p-value',
        },
      },
      note: 'Pre-registered protocol recorded in README.md before the evaluation run. Keys are read from the environment only; prompts and responses are not persisted here. Null and negative results are reported as-is.',
    };

    const budgetBase = {
      hardCapCny: HARD_CAP_CNY,
      maxCalls: MAX_CALLS,
      preflightWorstCaseCalls: preflight.worstCaseCalls,
      preflightPerCallBoundCny: preflight.perCallBoundCny,
      preflightWorstCaseCostBoundCny: preflight.worstCaseCostBoundCny,
      inputPriceCnyPerMillion: 3,
      outputPriceCnyPerMillion: 9,
      maxOutputTokens: 512,
    };

    const pilot = await runPilot(budgeted);
    const selected = pilot
      .filter((record) => record.eligible)
      .map((record) => {
        const candidate = CANDIDATE_POOL.find((entry) => entry.id === record.id);
        if (candidate === undefined) throw new Error(`Unknown candidate ${record.id}`);
        return candidate;
      });
    console.log(
      `Pilot: ${pilot.length} calls; ${selected.length} eligible initial-failure candidates (${selected.map((c) => c.id).join(', ') || 'none'}).`,
    );

    if (selected.length < MIN_CHALLENGE_SET) {
      const stats = budgeted.snapshot();
      const output: OutputFile = {
        ...baseOutput,
        budget: { ...budgetBase, ...spend(stats) },
        status: 'inconclusive_insufficient_initial_failures',
        pilot: {
          candidateCount: pilot.length,
          eligibleCount: selected.length,
          minChallengeSet: MIN_CHALLENGE_SET,
          selectedIds: selected.map((candidate) => candidate.id),
          records: pilot,
        },
        main: { repetitions: REPETITIONS, selectedIds: [], records: [] },
        summary: {
          note: `Fewer than ${MIN_CHALLENGE_SET} candidates failed initial validation without being repaired by AutoFix; the main trial was not started.`,
        },
      };
      console.log(
        `Inconclusive: only ${selected.length} eligible candidates (< ${MIN_CHALLENGE_SET}); main trial not started.`,
      );
      if (cli.output !== null) await writeFile(cli.output, `${JSON.stringify(output, null, 2)}\n`);
      return { exitCode: 0, output };
    }

    const mainRecords = await runMain(budgeted, selected, preflight.baseDir);
    const summary = analyze(mainRecords);
    const stats = budgeted.snapshot();
    const output: OutputFile = {
      ...baseOutput,
      budget: { ...budgetBase, ...spend(stats) },
      status: 'completed',
      pilot: {
        candidateCount: pilot.length,
        eligibleCount: selected.length,
        minChallengeSet: MIN_CHALLENGE_SET,
        selectedIds: selected.map((candidate) => candidate.id),
        records: pilot,
      },
      main: {
        repetitions: REPETITIONS,
        selectedIds: selected.map((candidate) => candidate.id),
        records: mainRecords,
      },
      summary,
    };
    if (cli.output !== null) await writeFile(cli.output, `${JSON.stringify(output, null, 2)}\n`);

    const accuracy = summary.accuracy as ReturnType<typeof pairedBinaryStats>;
    console.log(
      `Main: ${mainRecords.length} runs across ${summary.pairs as number} pairs; accuracy A=${accuracy.aRate.toFixed(3)} B=${accuracy.bRate.toFixed(3)} delta=${accuracy.delta.toFixed(3)} CI=[${accuracy.ci95[0].toFixed(3)}, ${accuracy.ci95[1].toFixed(3)}] McNemar p=${accuracy.mcnemarExactP.toFixed(3)}; gate=${(summary.gate as { decision: string }).decision}.`,
    );
    console.log(
      `Spend: ${stats.calls} calls, ${stats.inputTokens} input / ${stats.outputTokens} output tokens, actual cost bound CNY ${stats.actualCostBoundCny.toFixed(4)} (reserved bound CNY ${stats.reservedCostBoundCny.toFixed(4)}).`,
    );
    if (cli.smoke) {
      assert(accuracy.aRate < 1, `smoke control arm should not be perfect (A=${accuracy.aRate})`);
      assert(accuracy.bRate === 1, `smoke enriched arm should be perfect (B=${accuracy.bRate})`);
      assert(
        (summary.pairs as number) === CANDIDATE_POOL.length * REPETITIONS,
        'smoke pair count mismatch',
      );
      const injections = summary.injections as { armBRunsWithInjection: number; armBRuns: number };
      console.log(
        `Smoke injections: ${injections.armBRunsWithInjection}/${injections.armBRuns} arm-B runs. Provider: ${providerLabel}.`,
      );
      assert(
        injections.armBRunsWithInjection === injections.armBRuns && injections.armBRuns > 0,
        'smoke arm B runs should all have injected a recall pack',
      );
      assert(
        (summary.gate as { acceptedPositive: boolean }).acceptedPositive,
        'smoke summary should be an accepted positive',
      );
      console.log(
        'SMOKE assertions passed (offline, real Microglia store, deterministic provider).',
      );
    }
    return { exitCode: 0, output };
  } finally {
    await rm(preflight.baseDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  let cli: CliOptions;
  try {
    cli = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(errorInfo(error).message);
    process.exitCode = 1;
    return;
  }
  try {
    const result = await run(cli);
    process.exitCode = result.exitCode;
  } catch (error) {
    if (error instanceof BudgetAbortError) {
      console.error(`ABORTED: ${error.reason}. No further calls were made.`);
      process.exitCode = 4;
      return;
    }
    console.error(`ERROR: ${errorInfo(error).message}`);
    process.exitCode = 1;
  }
}

await main();
