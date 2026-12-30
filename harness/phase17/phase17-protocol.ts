/**
 * Phase 17 paired live evaluation — pre-registered protocol.
 *
 * This module is the single source of truth for the experiment described in
 * README.md ("Phase 17 — paired live evaluation protocol"). Everything here
 * is fixed before any live provider call:
 *
 *   - the candidate pool of LLM-route requests, their ContextSchema and their
 *     reference SpEL expressions;
 *   - the semantic equivalence table used for scoring;
 *   - the memory-priming plan (distinct synthetic tasks, real Microglia
 *     distillation thresholds) and the per-run fresh-store rule;
 *   - the pilot eligibility rule (initial validation fails and AutoFix cannot
 *     repair it), the minimum challenge-set size, and the paired design;
 *   - pricing upper bounds, call ceiling and the CNY 10 hard cap.
 *
 * Nothing in this file performs network calls. `run-paired-live.ts` consumes
 * it.
 */
import type { ContextSchema } from '@agentix-e/nl2spel';
import { SpelExpressionParser, StandardEvaluationContext } from '@agentix-e/spel-ts';

// ------------------------------------------------------------
// Schemas and evaluation table
// ------------------------------------------------------------

/**
 * ContextSchema for the challenge domain. Several field names differ from the
 * natural-language words used in requests (`statusCode` vs "status",
 * `ageInDays` vs "age", `reopenCount` vs "reopened", ...), which is the real
 * mapping problem context validation is meant to catch.
 */
export const TICKET_SCHEMA: ContextSchema = {
  root: {
    name: 'ticket',
    type: 'Ticket',
    fields: {
      statusCode: { type: 'string' },
      priorityCode: { type: 'string' },
      ageInDays: { type: 'number' },
      reopenCount: { type: 'number' },
      assigneeName: { type: 'string' },
      labelSet: { type: 'string' },
      isEscalated: { type: 'boolean' },
      slaHours: { type: 'number' },
    },
    methods: {},
  },
  variables: {},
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
 * Fixed evaluation rows. Every reference expression must evaluate on every row
 * and produce both true and false outcomes (asserted by `checkPreflight` in
 * the runner), and every pair of references must be distinguishable on at
 * least one row.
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
 * Candidate pool (27 LLM-route requests). Every query uses developer-style
 * connectors (`&&`, `||`, `!`) and natural field words that do not always
 * match the schema field names. `checkPreflight` verifies offline that every
 * query bypasses Layer 0 and Layer 1 and reaches the LLM layer.
 */
export const CANDIDATE_POOL: readonly Candidate[] = [
  {
    id: 'Q01',
    query: "tickets where status equals 'open' && age > 7",
    reference: "#ticket.statusCode == 'open' and #ticket.ageInDays > 7",
  },
  {
    id: 'Q02',
    query: 'tickets where age >= 3 && age <= 10',
    reference: '#ticket.ageInDays >= 3 and #ticket.ageInDays <= 10',
  },
  {
    id: 'Q03',
    query: "tickets where reopened more than 2 times && status != 'closed'",
    reference: "#ticket.reopenCount > 2 and #ticket.statusCode != 'closed'",
  },
  {
    id: 'Q04',
    query: "tickets where status equals 'open' || status equals 'pending'",
    reference: "#ticket.statusCode == 'open' or #ticket.statusCode == 'pending'",
  },
  {
    id: 'Q05',
    query: "tickets where !(status equals 'closed')",
    reference: "#ticket.statusCode != 'closed'",
  },
  {
    id: 'Q06',
    query:
      "tickets where status equals 'open' && (priority equals 'high' || priority equals 'urgent') && age > 1",
    reference:
      "#ticket.statusCode == 'open' and (#ticket.priorityCode == 'high' or #ticket.priorityCode == 'urgent') and #ticket.ageInDays > 1",
  },
  {
    id: 'Q07',
    query: "tickets where age > 14 && reopened at least 3 times && priority != 'low'",
    reference:
      "#ticket.ageInDays > 14 and #ticket.reopenCount >= 3 and #ticket.priorityCode != 'low'",
  },
  {
    id: 'Q08',
    query: "tickets where assignee equals 'alice' || assignee equals 'bob'",
    reference: "#ticket.assigneeName == 'alice' or #ticket.assigneeName == 'bob'",
  },
  {
    id: 'Q09',
    query: "tickets where status != 'closed' && age >= 30",
    reference: "#ticket.statusCode != 'closed' and #ticket.ageInDays >= 30",
  },
  {
    id: 'Q10',
    query: "tickets where priority equals 'urgent' && status != 'closed' && !escalated",
    reference:
      "#ticket.priorityCode == 'urgent' and #ticket.statusCode != 'closed' and #ticket.isEscalated == false",
  },
  {
    id: 'Q11',
    query: "tickets where (status equals 'open' || status equals 'pending') && age > 3",
    reference:
      "(#ticket.statusCode == 'open' or #ticket.statusCode == 'pending') and #ticket.ageInDays > 3",
  },
  {
    id: 'Q12',
    query: "tickets where priority == 'urgent' && status == 'open' && age > 2",
    reference:
      "#ticket.priorityCode == 'urgent' and #ticket.statusCode == 'open' and #ticket.ageInDays > 2",
  },
  {
    id: 'Q13',
    query: 'tickets where age > 10 || reopened more than 1 time',
    reference: '#ticket.ageInDays > 10 or #ticket.reopenCount > 1',
  },
  {
    id: 'Q14',
    query: "tickets where slaHours < 4 || priority equals 'urgent'",
    reference: "#ticket.slaHours < 4 or #ticket.priorityCode == 'urgent'",
  },
  {
    id: 'Q15',
    query: "tickets where status equals 'open' && slaHours <= 24",
    reference: "#ticket.statusCode == 'open' and #ticket.slaHours <= 24",
  },
  {
    id: 'Q16',
    query: "tickets where labels include 'vip' && reopened == 0",
    reference: "#ticket.labelSet.contains('vip') and #ticket.reopenCount == 0",
  },
  {
    id: 'Q17',
    query: "tickets where assignee equals 'carol' && status != 'closed'",
    reference: "#ticket.assigneeName == 'carol' and #ticket.statusCode != 'closed'",
  },
  {
    id: 'Q18',
    query: "tickets where priority equals 'high' && age <= 5 && reopened == 0",
    reference:
      "#ticket.priorityCode == 'high' and #ticket.ageInDays <= 5 and #ticket.reopenCount == 0",
  },
  {
    id: 'Q19',
    query: 'tickets where !escalated && slaHours > 48',
    reference: '#ticket.isEscalated == false and #ticket.slaHours > 48',
  },
  {
    id: 'Q20',
    query: "tickets where reopened >= 1 && (priority equals 'high' || priority equals 'urgent')",
    reference:
      "#ticket.reopenCount >= 1 and (#ticket.priorityCode == 'high' or #ticket.priorityCode == 'urgent')",
  },
  {
    id: 'Q21',
    query: "tickets where slaHours >= 12 && slaHours <= 24 && status != 'closed'",
    reference:
      "#ticket.slaHours >= 12 and #ticket.slaHours <= 24 and #ticket.statusCode != 'closed'",
  },
  {
    id: 'Q22',
    query: "tickets where priority != 'low' && age > 7 && slaHours < 16",
    reference: "#ticket.priorityCode != 'low' and #ticket.ageInDays > 7 and #ticket.slaHours < 16",
  },
  {
    id: 'Q23',
    query: "tickets where assignee != 'unassigned' && reopened >= 2",
    reference: "#ticket.assigneeName != 'unassigned' and #ticket.reopenCount >= 2",
  },
  {
    id: 'Q24',
    query: 'tickets where age > 20 || slaHours > 72',
    reference: '#ticket.ageInDays > 20 or #ticket.slaHours > 72',
  },
  {
    id: 'Q25',
    query: "tickets where reopened < 2 && !escalated && priority equals 'high'",
    reference:
      "#ticket.reopenCount < 2 and #ticket.isEscalated == false and #ticket.priorityCode == 'high'",
  },
  {
    id: 'Q26',
    query: "tickets where status equals 'open' && reopened >= 1 && slaHours < 12",
    reference:
      "#ticket.statusCode == 'open' and #ticket.reopenCount >= 1 and #ticket.slaHours < 12",
  },
  {
    id: 'Q27',
    query: "tickets where priority equals 'urgent' || slaHours <= 2",
    reference: "#ticket.priorityCode == 'urgent' or #ticket.slaHours <= 2",
  },
];

// ------------------------------------------------------------
// Priming plan (real Microglia distillation, no live calls)
// ------------------------------------------------------------

/** Microglia task type shared by priming and evaluation. */
export const TASK_TYPE = 'spel-generation';

/**
 * Synthetic priming tasks. `context.CTX-UNKNOWN_FIELD` outcome events need 8
 * distinct tasks and a reasoned down-rating needs 17 distinct tasks to cross
 * the default activation threshold; both are distinct synthetic tasks and use
 * no provider calls. The reason text is kept under Microglia's 64-character
 * reason-code limit so it is not truncated in the distilled statement.
 */
export const PRIMING = {
  outcomeCode: 'context.CTX-UNKNOWN_FIELD',
  outcomeTasks: 8,
  ratingReason: 'field names not declared in the context schema',
  ratingTasks: 17,
} as const;

// ------------------------------------------------------------
// Design constants and cost controls
// ------------------------------------------------------------

export const PROTOCOL_VERSION = 'phase17-v1';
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
/** Safety budget used only by the preflight estimate for correction prompts. */
export const PREFLIGHT_EXTRA_PROMPT_TOKENS = 1600;

export const BOOTSTRAP_RESAMPLES = 10000;
export const BOOTSTRAP_SEED = 17000;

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
