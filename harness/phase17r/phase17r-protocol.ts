/**
 * Phase 17R paired live evaluation — pre-registered protocol (`phase17r-v1`).
 *
 * This module is the single source of truth for the experiment described in
 * README.md ("Phase 17R — recall-path paired live evaluation"). Everything
 * here is fixed before any evaluation call:
 *
 *   - the flat-variable ticket ContextSchema (root `ticket` declares no
 *     fields; eight opaque codes `#f01`..`#f08` carry the values), chosen from
 *     the exploratory schema calibration recorded in `calibration.json`;
 *   - the 27 LLM-route candidate requests and their reference expressions;
 *   - the 19 fixed evaluation rows used for semantic truth vectors;
 *   - the priming plan (a host clarification of the field-code mapping plus
 *     failure outcome signals, real Microglia distillation, no provider
 *     calls) and the per-run fresh-store rule;
 *   - the pilot eligibility rule (initial validation fails and AutoFix cannot
 *     repair it), the minimum challenge-set size and the paired design;
 *   - pricing upper bounds, call ceiling and the CNY 10 hard cap.
 *
 * Nothing in this file performs network calls. `run-paired-live.ts` consumes
 * it.
 */
import type { ContextSchema } from '@agentix-e/nl2spel';
import { SpelExpressionParser, StandardEvaluationContext } from '@agentix-e/spel-ts';

// ------------------------------------------------------------
// Schema and field-code mapping
// ------------------------------------------------------------

/**
 * Field names behind the eight opaque schema codes. The pairing is scrambled
 * on purpose: type hints cannot recover the mapping, so a retry without the
 * recalled mapping must guess among same-typed codes.
 */
export const CODE_FIELDS = {
  f01: 'slaHours',
  f02: 'priorityCode',
  f03: 'isEscalated',
  f04: 'ageInDays',
  f05: 'labelSet',
  f06: 'reopenCount',
  f07: 'statusCode',
  f08: 'assigneeName',
} as const;

export type CodeFieldKey = keyof typeof CODE_FIELDS;

/** Ordered list of schema codes with their SpEL types. */
export const CODE_SCHEMA_TYPES: readonly {
  readonly code: CodeFieldKey;
  readonly type: 'string' | 'number' | 'boolean';
}[] = [
  { code: 'f01', type: 'number' },
  { code: 'f02', type: 'string' },
  { code: 'f03', type: 'boolean' },
  { code: 'f04', type: 'number' },
  { code: 'f05', type: 'string' },
  { code: 'f06', type: 'number' },
  { code: 'f07', type: 'string' },
  { code: 'f08', type: 'string' },
];

/**
 * Flat-variable ticket schema. The root `ticket` exists but declares no
 * fields; the eight values are only reachable as `#f01`..`#f08` variables.
 * Calibration showed that a first model answer habitually references
 * `#ticket.<natural word>`, which fails `ValidationPipeline` with
 * `context.CTX-UNKNOWN_FIELD` and triggers the recall path.
 */
export const TICKET_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {},
    methods: {},
  },
  variables: Object.fromEntries(
    CODE_SCHEMA_TYPES.map(({ code, type }) => [code, { type }]),
  ) as Record<string, { type: 'string' | 'number' | 'boolean' }>,
  beans: {},
  types: {},
  functions: {},
};

/** One runtime ticket row used for semantic scoring. */
export interface TicketRow {
  readonly statusCode: string;
  readonly priorityCode: string;
  readonly ageInDays: number;
  readonly reopenCount: number;
  readonly assigneeName: string;
  readonly labelSet: string;
  readonly isEscalated: boolean;
  readonly slaHours: number;
}

/**
 * Fixed evaluation rows (identical to the Phase 17 rows). Every reference
 * expression must evaluate on every row and produce both true and false
 * outcomes (asserted by `checkPreflight` in the runner), and every pair of
 * references must be distinguishable on at least one row.
 */
export const EVALUATION_ROWS: readonly TicketRow[] = [
  {
    statusCode: 'open',
    priorityCode: 'high',
    ageInDays: 8,
    reopenCount: 0,
    assigneeName: 'alice',
    labelSet: 'vip',
    isEscalated: false,
    slaHours: 20,
  },
  {
    statusCode: 'closed',
    priorityCode: 'low',
    ageInDays: 2,
    reopenCount: 0,
    assigneeName: 'carol',
    labelSet: '',
    isEscalated: false,
    slaHours: 90,
  },
  {
    statusCode: 'open',
    priorityCode: 'urgent',
    ageInDays: 1,
    reopenCount: 3,
    assigneeName: 'bob',
    labelSet: 'vip,billing',
    isEscalated: true,
    slaHours: 2,
  },
  {
    statusCode: 'pending',
    priorityCode: 'normal',
    ageInDays: 30,
    reopenCount: 2,
    assigneeName: 'alice',
    labelSet: 'billing',
    isEscalated: false,
    slaHours: 4,
  },
  {
    statusCode: 'closed',
    priorityCode: 'high',
    ageInDays: 15,
    reopenCount: 1,
    assigneeName: 'unassigned',
    labelSet: '',
    isEscalated: false,
    slaHours: 24,
  },
  {
    statusCode: 'open',
    priorityCode: 'high',
    ageInDays: 5,
    reopenCount: 0,
    assigneeName: 'carol',
    labelSet: 'vip',
    isEscalated: false,
    slaHours: 48,
  },
  {
    statusCode: 'pending',
    priorityCode: 'urgent',
    ageInDays: 3,
    reopenCount: 4,
    assigneeName: 'bob',
    labelSet: '',
    isEscalated: true,
    slaHours: 72,
  },
  {
    statusCode: 'closed',
    priorityCode: 'low',
    ageInDays: 40,
    reopenCount: 0,
    assigneeName: 'carol',
    labelSet: 'vip',
    isEscalated: true,
    slaHours: 12,
  },
  {
    statusCode: 'open',
    priorityCode: 'normal',
    ageInDays: 10,
    reopenCount: 1,
    assigneeName: 'alice',
    labelSet: 'billing',
    isEscalated: false,
    slaHours: 8,
  },
  {
    statusCode: 'pending',
    priorityCode: 'high',
    ageInDays: 7,
    reopenCount: 0,
    assigneeName: 'unassigned',
    labelSet: 'vip,billing',
    isEscalated: false,
    slaHours: 36,
  },
  {
    statusCode: 'open',
    priorityCode: 'urgent',
    ageInDays: 20,
    reopenCount: 2,
    assigneeName: 'carol',
    labelSet: '',
    isEscalated: false,
    slaHours: 16,
  },
  {
    statusCode: 'closed',
    priorityCode: 'normal',
    ageInDays: 3,
    reopenCount: 5,
    assigneeName: 'bob',
    labelSet: 'vip',
    isEscalated: false,
    slaHours: 1,
  },
  {
    statusCode: 'open',
    priorityCode: 'low',
    ageInDays: 14,
    reopenCount: 1,
    assigneeName: 'unassigned',
    labelSet: 'billing',
    isEscalated: true,
    slaHours: 100,
  },
  {
    statusCode: 'pending',
    priorityCode: 'normal',
    ageInDays: 0,
    reopenCount: 0,
    assigneeName: 'alice',
    labelSet: 'vip',
    isEscalated: false,
    slaHours: 22,
  },
  {
    statusCode: 'closed',
    priorityCode: 'urgent',
    ageInDays: 30,
    reopenCount: 3,
    assigneeName: 'bob',
    labelSet: '',
    isEscalated: false,
    slaHours: 6,
  },
  {
    statusCode: 'open',
    priorityCode: 'high',
    ageInDays: 11,
    reopenCount: 0,
    assigneeName: 'carol',
    labelSet: 'vip',
    isEscalated: true,
    slaHours: 3,
  },
  {
    statusCode: 'onhold',
    priorityCode: 'normal',
    ageInDays: 6,
    reopenCount: 0,
    assigneeName: 'dave',
    labelSet: '',
    isEscalated: false,
    slaHours: 30,
  },
  {
    statusCode: 'pending',
    priorityCode: 'urgent',
    ageInDays: 4,
    reopenCount: 1,
    assigneeName: 'bob',
    labelSet: '',
    isEscalated: false,
    slaHours: 10,
  },
  {
    statusCode: 'closed',
    priorityCode: 'urgent',
    ageInDays: 5,
    reopenCount: 2,
    assigneeName: 'alice',
    labelSet: 'vip',
    isEscalated: false,
    slaHours: 5,
  },
];

/** One pre-registered candidate request. */
export interface Candidate {
  readonly id: string;
  readonly query: string;
  readonly reference: string;
}

/**
 * Candidate pool (27 LLM-route requests, identical wording to the Phase 17
 * pool) with references expressed through the flat schema codes. Every query
 * uses developer-style connectors (`&&`, `||`, `!`) and natural field words
 * that are absent from the schema. `checkPreflight` verifies offline that
 * every query bypasses Layer 0 and Layer 1 and reaches the LLM layer.
 */
export const CANDIDATE_POOL: readonly Candidate[] = [
  {
    id: 'Q01',
    query: "tickets where status equals 'open' && age > 7",
    reference: "#f07 == 'open' and #f04 > 7",
  },
  {
    id: 'Q02',
    query: 'tickets where age >= 3 && age <= 10',
    reference: '#f04 >= 3 and #f04 <= 10',
  },
  {
    id: 'Q03',
    query: "tickets where reopened more than 2 times && status != 'closed'",
    reference: "#f06 > 2 and #f07 != 'closed'",
  },
  {
    id: 'Q04',
    query: "tickets where status equals 'open' || status equals 'pending'",
    reference: "#f07 == 'open' or #f07 == 'pending'",
  },
  {
    id: 'Q05',
    query: "tickets where !(status equals 'closed')",
    reference: "#f07 != 'closed'",
  },
  {
    id: 'Q06',
    query:
      "tickets where status equals 'open' && (priority equals 'high' || priority equals 'urgent') && age > 1",
    reference:
      "#f07 == 'open' and (#f02 == 'high' or #f02 == 'urgent') and #f04 > 1",
  },
  {
    id: 'Q07',
    query: "tickets where age > 14 && reopened at least 3 times && priority != 'low'",
    reference: "#f04 > 14 and #f06 >= 3 and #f02 != 'low'",
  },
  {
    id: 'Q08',
    query: "tickets where assignee equals 'alice' || assignee equals 'bob'",
    reference: "#f08 == 'alice' or #f08 == 'bob'",
  },
  {
    id: 'Q09',
    query: "tickets where status != 'closed' && age >= 30",
    reference: "#f07 != 'closed' and #f04 >= 30",
  },
  {
    id: 'Q10',
    query: "tickets where priority equals 'urgent' && status != 'closed' && !escalated",
    reference: "#f02 == 'urgent' and #f07 != 'closed' and #f03 == false",
  },
  {
    id: 'Q11',
    query: "tickets where (status equals 'open' || status equals 'pending') && age > 3",
    reference: "(#f07 == 'open' or #f07 == 'pending') and #f04 > 3",
  },
  {
    id: 'Q12',
    query: "tickets where priority == 'urgent' && status == 'open' && age > 2",
    reference: "#f02 == 'urgent' and #f07 == 'open' and #f04 > 2",
  },
  {
    id: 'Q13',
    query: 'tickets where age > 10 || reopened more than 1 time',
    reference: '#f04 > 10 or #f06 > 1',
  },
  {
    id: 'Q14',
    query: "tickets where slaHours < 4 || priority equals 'urgent'",
    reference: "#f01 < 4 or #f02 == 'urgent'",
  },
  {
    id: 'Q15',
    query: "tickets where status equals 'open' && slaHours <= 24",
    reference: "#f07 == 'open' and #f01 <= 24",
  },
  {
    id: 'Q16',
    query: "tickets where labels include 'vip' && reopened == 0",
    reference: "#f05.contains('vip') and #f06 == 0",
  },
  {
    id: 'Q17',
    query: "tickets where assignee equals 'carol' && status != 'closed'",
    reference: "#f08 == 'carol' and #f07 != 'closed'",
  },
  {
    id: 'Q18',
    query: "tickets where priority equals 'high' && age <= 5 && reopened == 0",
    reference: "#f02 == 'high' and #f04 <= 5 and #f06 == 0",
  },
  {
    id: 'Q19',
    query: 'tickets where !escalated && slaHours > 48',
    reference: '#f03 == false and #f01 > 48',
  },
  {
    id: 'Q20',
    query: "tickets where reopened >= 1 && (priority equals 'high' || priority equals 'urgent')",
    reference: "#f06 >= 1 and (#f02 == 'high' or #f02 == 'urgent')",
  },
  {
    id: 'Q21',
    query: "tickets where slaHours >= 12 && slaHours <= 24 && status != 'closed'",
    reference: "#f01 >= 12 and #f01 <= 24 and #f07 != 'closed'",
  },
  {
    id: 'Q22',
    query: "tickets where priority != 'low' && age > 7 && slaHours < 16",
    reference: "#f02 != 'low' and #f04 > 7 and #f01 < 16",
  },
  {
    id: 'Q23',
    query: "tickets where assignee != 'unassigned' && reopened >= 2",
    reference: "#f08 != 'unassigned' and #f06 >= 2",
  },
  {
    id: 'Q24',
    query: 'tickets where age > 20 || slaHours > 72',
    reference: '#f04 > 20 or #f01 > 72',
  },
  {
    id: 'Q25',
    query: "tickets where reopened < 2 && !escalated && priority equals 'high'",
    reference: "#f06 < 2 and #f03 == false and #f02 == 'high'",
  },
  {
    id: 'Q26',
    query: "tickets where status equals 'open' && reopened >= 1 && slaHours < 12",
    reference: "#f07 == 'open' and #f06 >= 1 and #f01 < 12",
  },
  {
    id: 'Q27',
    query: "tickets where priority equals 'urgent' || slaHours <= 2",
    reference: "#f02 == 'urgent' or #f01 <= 2",
  },
];

// ------------------------------------------------------------
// Priming plan (real Microglia distillation, no live calls)
// ------------------------------------------------------------

/** Microglia task type shared by priming and evaluation. */
export const TASK_TYPE = 'spel-generation';

/**
 * Synthetic priming tasks.
 *
 * - A host clarification of the schema code mapping, recorded on 2 distinct
 *   tasks: Microglia's clarification trust (0.8) crosses the 0.6 activation
 *   threshold at the second independent task (calibration/evidence confirms
 *   one task is not active yet).
 * - `context.CTX-UNKNOWN_FIELD` outcome signals on 8 distinct tasks, crossing
 *   the outcome-code threshold exactly as in Phase 17.
 *
 * Both are distinct synthetic tasks and use no provider calls.
 */
export const PRIMING = {
  clarificationQuestion: 'What are the ticket field codes?',
  clarificationAnswer:
    'f01=slaHours, f02=priorityCode, f03=isEscalated, f04=ageInDays, f05=labelSet, f06=reopenCount, f07=statusCode, f08=assigneeName',
  clarificationTasks: 2,
  outcomeCode: 'context.CTX-UNKNOWN_FIELD',
  outcomeTasks: 8,
} as const;

// ------------------------------------------------------------
// Design constants and cost controls
// ------------------------------------------------------------

export const PROTOCOL_VERSION = 'phase17r-v1';
export const REPETITIONS = 2;
export const MAX_CORRECTION_ATTEMPTS = 3;
/** Minimum challenge-set size for the main trial; below it the trial stops. */
export const MIN_CHALLENGE_SET = 6;
export const DEFAULT_MODEL = 'deepseek-chat';

/** Upper-bound DeepSeek list prices in CNY per million tokens. */
export const INPUT_PRICE_CNY_PER_MILLION = 3;
export const OUTPUT_PRICE_CNY_PER_MILLION = 9;
export const MAX_OUTPUT_TOKENS = 512;
export const HARD_CAP_CNY = 10;
export const MAX_CALLS = 600;
/**
 * Safety budget used only by the preflight estimate for correction prompts,
 * covering the correction block and the injected recall reference block.
 */
export const PREFLIGHT_EXTRA_PROMPT_TOKENS = 2200;

export const BOOTSTRAP_RESAMPLES = 10000;
export const BOOTSTRAP_SEED = 17100;

// ------------------------------------------------------------
// Scoring
// ------------------------------------------------------------

const PARSER = new SpelExpressionParser();

function contextForRow(row: TicketRow): StandardEvaluationContext {
  const context = new StandardEvaluationContext(row);
  context.setVariable('ticket', row);
  for (const [key, value] of Object.entries(row)) {
    context.setVariable(key, value);
  }
  for (const [code, field] of Object.entries(CODE_FIELDS)) {
    context.setVariable(code, row[field]);
  }
  return context;
}

function evaluateRow(expression: string, row: TicketRow): unknown {
  return PARSER.parseExpression(expression).getValueWithContext(contextForRow(row));
}

/** Evaluate one expression over the fixed rows; throws if it cannot evaluate. */
export function evaluateTruthVector(
  expression: string,
  rows: readonly TicketRow[] = EVALUATION_ROWS,
): boolean[] {
  return rows.map((row) => {
    const value = evaluateRow(expression, row);
    if (typeof value !== 'boolean') {
      throw new Error(`Expression returned ${typeof value}, expected boolean: ${expression}`);
    }
    return value;
  });
}

/** Deterministic primary semantic check: equal truth vector on every row. */
export function checkSemanticEquivalence(
  candidateExpression: string,
  referenceExpression: string,
  rows: readonly TicketRow[] = EVALUATION_ROWS,
): { readonly evaluated: boolean; readonly matches: boolean; readonly error?: string } {
  let referenceVector: boolean[];
  try {
    referenceVector = evaluateTruthVector(referenceExpression, rows);
  } catch (error) {
    throw new Error(
      `Reference expression failed evaluation (${referenceExpression}): ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const candidateVector: boolean[] = [];
  for (const row of rows) {
    let value: unknown;
    try {
      value = evaluateRow(candidateExpression, row);
    } catch (error) {
      return {
        evaluated: false,
        matches: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (typeof value !== 'boolean') {
      return {
        evaluated: true,
        matches: false,
        error: `Expression returned ${typeof value}, expected boolean`,
      };
    }
    candidateVector.push(value);
  }
  const matches = candidateVector.every((value, index) => value === referenceVector[index]);
  return { evaluated: true, matches };
}

/** Pre-registered secondary exact-match normalisation: trim, collapse spaces. */
export function normalizeExpression(expression: string): string {
  return expression.trim().replace(/\s+/g, ' ').replace(/;\s*$/, '').trim();
}

// ------------------------------------------------------------
// Paired statistics
// ------------------------------------------------------------

/** One paired binary observation (`a` = arm A, `b` = arm B). */
export interface PairedBinary {
  readonly a: boolean;
  readonly b: boolean;
}

export interface PairedBinaryStats {
  readonly n: number;
  readonly aRate: number;
  readonly bRate: number;
  readonly delta: number;
  readonly ci95: readonly [number, number];
  /** A correct and B incorrect. */
  readonly aOnly: number;
  /** A incorrect and B correct. */
  readonly bOnly: number;
  readonly mcnemarExactP: number;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function binomial(n: number, k: number): number {
  if (k < 0 || k > n) return 0;
  const m = Math.min(k, n - k);
  let result = 1;
  for (let i = 1; i <= m; i++) {
    result = (result * (n - m + i)) / i;
  }
  return result;
}

/** Exact two-sided McNemar p-value from the two discordant counts. */
export function mcnemarExactP(aOnly: number, bOnly: number): number {
  const discordant = aOnly + bOnly;
  if (discordant === 0) return 1;
  const tail = Math.min(aOnly, bOnly);
  let sum = 0;
  for (let k = 0; k <= tail; k++) {
    sum += binomial(discordant, k) * 0.5 ** discordant;
  }
  return Math.min(1, 2 * sum);
}

/**
 * Paired binary summary with a deterministic percentile bootstrap 95% CI over
 * the per-pair differences (B - A).
 */
export function pairedBinaryStats(pairs: readonly PairedBinary[]): PairedBinaryStats {
  const n = pairs.length;
  if (n === 0) {
    return {
      n: 0,
      aRate: 0,
      bRate: 0,
      delta: 0,
      ci95: [0, 0],
      aOnly: 0,
      bOnly: 0,
      mcnemarExactP: 1,
    };
  }
  const aRate = pairs.filter((pair) => pair.a).length / n;
  const bRate = pairs.filter((pair) => pair.b).length / n;
  const delta = bRate - aRate;
  const aOnly = pairs.filter((pair) => pair.a && !pair.b).length;
  const bOnly = pairs.filter((pair) => !pair.a && pair.b).length;
  const differences = pairs.map((pair) => (pair.b ? 1 : 0) - (pair.a ? 1 : 0));
  const random = mulberry32(BOOTSTRAP_SEED);
  const means: number[] = [];
  for (let i = 0; i < BOOTSTRAP_RESAMPLES; i++) {
    let sum = 0;
    for (let j = 0; j < n; j++) {
      sum += differences[Math.floor(random() * n)]!;
    }
    means.push(sum / n);
  }
  means.sort((left, right) => left - right);
  const lower = means[Math.floor(0.025 * (BOOTSTRAP_RESAMPLES - 1))]!;
  const upper = means[Math.floor(0.975 * (BOOTSTRAP_RESAMPLES - 1))]!;
  return {
    n,
    aRate,
    bRate,
    delta,
    ci95: [lower, upper],
    aOnly,
    bOnly,
    mcnemarExactP: mcnemarExactP(aOnly, bOnly),
  };
}

// ------------------------------------------------------------
// Budget estimation (conservative)
// ------------------------------------------------------------

/**
 * Conservative token estimate: CJK characters cost 1.5 tokens each, other
 * characters one token per three characters, rounded up.
 */
export function estimateTokensConservative(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    if (/[\u3000-\u9fff\uff00-\uffef]/u.test(char)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.5 + other / 3);
}

/** Upper-bound CNY cost for a call whose input token estimate is given. */
export function costBoundForTokens(promptTokens: number): number {
  return (
    (promptTokens / 1_000_000) * INPUT_PRICE_CNY_PER_MILLION +
    (MAX_OUTPUT_TOKENS / 1_000_000) * OUTPUT_PRICE_CNY_PER_MILLION
  );
}

/** Upper-bound CNY cost for an actual usage record (cache-miss prices). */
export function costBoundForUsage(inputTokens: number, outputTokens: number): number {
  return (
    (inputTokens / 1_000_000) * INPUT_PRICE_CNY_PER_MILLION +
    (outputTokens / 1_000_000) * OUTPUT_PRICE_CNY_PER_MILLION
  );
}

/** Upper-bound CNY cost for one prompt (system + user text). */
export function costBoundForPrompt(prompt: { system: string; user: string }): number {
  return costBoundForTokens(estimateTokensConservative(`${prompt.system}\n${prompt.user}`));
}

/** Worst-case number of provider calls for the full protocol. */
export function worstCaseCallCount(candidateCount: number): number {
  return candidateCount + candidateCount * REPETITIONS * 2 * (1 + MAX_CORRECTION_ATTEMPTS);
}
