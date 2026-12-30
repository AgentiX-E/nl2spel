/**
 * Clause decomposition for compound natural-language rules.
 *
 * A single comparison pattern matches a prefix and ignores the rest, so a
 * sentence that joins two conditions is silently answered with only the first
 * one: `金额大于1000且订单已确认` used to produce `#amount > 1000`, dropping the
 * confirmation requirement entirely. The result parses, so nothing downstream
 * notices — a materially weaker rule than the one that was asked for.
 *
 * This module splits such a sentence on its top-level logical connectors, has the
 * caller convert each clause independently, and joins the results with SpEL's
 * `and`/`or`. A clause that cannot be converted is reported rather than dropped:
 * a partial rule is never emitted.
 */

/**
 * The connectors this module recognises, and the SpEL operator each maps to.
 *
 * These are sticky so they can be matched at an exact offset in the *whole*
 * input: matching against a slice would make the `\b` in `\band\b` evaluate
 * against the slice boundary instead of the real preceding character, and
 * `ampersand` would then contain a conjunction. Longer alternatives come first
 * so that `或者` is not consumed as `或` followed by a stray `者`.
 */
const CONNECTORS: ReadonlyArray<{ pattern: RegExp; operator: 'and' | 'or' }> = [
  // Chinese conjunctions. `和` is only a conjunction outside a range context
  // (`价格在10和20之间` keeps it as the range separator) — see
  // `isChineseRangeConnector`.
  { pattern: /(?:并且|且|同时|而且|、|和)/y, operator: 'and' },
  { pattern: /(?:或者|或|要么)/y, operator: 'or' },
  // Clause punctuation. `金额大于1000，订单状态是已发货` joins two conditions
  // just like an explicit conjunction; treating the comma as punctuation only
  // let the comparison pattern answer with the first condition alone.
  { pattern: /[，,；;]/y, operator: 'and' },
  // English conjunctions, matched as whole words.
  { pattern: /\band\b/iy, operator: 'and' },
  { pattern: /\bor\b/iy, operator: 'or' },
];

export interface Clause {
  /** Clause text, trimmed. */
  text: string;
  /**
   * How this clause attaches to the previous one. The first clause carries
   * `'and'`, which is never used because a single clause needs no join.
   */
  connector: 'and' | 'or';
}

/** Raised when a compound sentence contains a clause that cannot be converted. */
export class UnconvertibleClauseError extends Error {
  /** Stable error code for programmatic handling. */
  public readonly code = 'NL2SPEL_UNCONVERTIBLE_CLAUSE';

  /** The clause texts that could not be converted. */
  public readonly unconvertible: readonly string[];

  /** The full input that was being decomposed. */
  public readonly input: string;

  constructor(input: string, unconvertible: readonly string[]) {
    const detail = unconvertible.map((clause) => `'${clause}'`).join(', ');
    super(
      `Cannot decompose '${input}': no conversion for ${detail}. ` +
        'Refusing to emit a partial rule.',
    );
    this.name = 'UnconvertibleClauseError';
    this.input = input;
    this.unconvertible = unconvertible;
  }
}

const QUOTES = new Set(["'", '"']);
const OPENERS: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
const CLOSERS = new Set([')', ']', '}']);

/** True when `ch` is a digit, used to protect the `and` inside `between 1 and 5`. */
const isDigit = (ch: string | undefined): boolean => ch !== undefined && ch >= '0' && ch <= '9';

/**
 * True when the `和` at `index` is the separator of a Chinese range expression
 * such as `价格在10和20之间`, rather than a conjunction between two clauses.
 */
function isChineseRangeConnector(input: string, index: number): boolean {
  const before = input.slice(0, index);
  const after = input.slice(index + 1);
  const opensRange = /(?:在|介于)[^，,；;]*$/.test(before);
  const closesRange = /^[^，,；;]*(?:之间|范围|以内)/.test(after);
  return opensRange && closesRange;
}

/**
 * Find the next top-level connector at or after `from`.
 *
 * Quote state and bracket depth are tracked so that a connector inside a string
 * literal such as `'A and B'`, or inside a bracketed sub-expression such as
 * `(a and b) or c`, is not treated as a split point.
 */
function nextConnector(
  input: string,
  from: number,
): { index: number; length: number; operator: 'and' | 'or' } | null {
  let depth = 0;
  let quote: string | null = null;

  for (let i = from; i < input.length; i += 1) {
    const ch = input[i]!;

    if (quote !== null) {
      if (ch === quote) {
        // SpEL escapes a quote by doubling it: 'it''s'.
        if (input[i + 1] === quote) {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (QUOTES.has(ch)) {
      quote = ch;
      continue;
    }
    if (ch in OPENERS) {
      depth += 1;
      continue;
    }
    if (CLOSERS.has(ch)) {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth > 0) continue;

    for (const { pattern, operator } of CONNECTORS) {
      // Sticky, so a hit means a hit at exactly this offset.
      pattern.lastIndex = i;
      const match = pattern.exec(input);
      if (!match) continue;
      const text = match[0];
      if (operator === 'and') {
        // An `and`, comma or `和` directly between two numbers belongs to a
        // range expression (`amount between 100 and 500`) or is a thousands
        // separator (`1,000`), not to a conjunction.
        let before = i - 1;
        while (before >= 0 && input[before] === ' ') before -= 1;
        let after = i + text.length;
        while (after < input.length && input[after] === ' ') after += 1;
        if (
          (text === 'and' || text === ',' || text === '，' || text === '和') &&
          isDigit(input[before]) &&
          isDigit(input[after])
        ) {
          continue;
        }
        if (text === '和' && isChineseRangeConnector(input, i)) continue;
      }
      return { index: i, length: text.length, operator };
    }
  }

  return null;
}

const TRAILING_SEPARATORS = new Set([
  '，',
  ',',
  '。',
  '.',
  '!',
  '！',
  '?',
  '？',
  ';',
  '；',
  ':',
  '：',
]);

/**
 * Strip trailing punctuation and whitespace from `input` in linear time.
 *
 * A regular expression such as `/[...,\s]+$/` backtracks polynomially when the
 * input ends in a long run of separators and then a non-separator, so CodeQL
 * flags it as a ReDoS risk. The scan below is O(n) with no backtracking.
 */
function trimTrailingSeparators(input: string): string {
  let end = input.length;
  while (end > 0) {
    const ch = input.charAt(end - 1);
    if (!TRAILING_SEPARATORS.has(ch) && ch.trim() !== '') break;
    end -= 1;
  }
  return end === input.length ? input : input.slice(0, end);
}

/**
 * Split `input` on its top-level logical connectors.
 *
 * Returns a single clause when there is no top-level connector, so the caller can
 * treat "one clause" and "no decomposition needed" identically.
 */
export function splitClauses(input: string): Clause[] {
  // Trailing punctuation does not introduce a clause: `金额大于1000,` is one
  // condition, not a condition plus an empty fragment.
  const scanned = trimTrailingSeparators(input);
  const clauses: Clause[] = [];
  let start = 0;
  let connector: 'and' | 'or' = 'and';
  let cursor = 0;

  for (;;) {
    const found = nextConnector(scanned, cursor);
    if (found === null) break;
    clauses.push({ text: scanned.slice(start, found.index).trim(), connector });
    connector = found.operator;
    start = found.index + found.length;
    cursor = start;
  }

  const tail = scanned.slice(start).trim();
  // A trailing connector leaves the final fragment empty: `金额大于1000且`.
  // Recording it as a clause makes the emptiness explicit to the caller instead
  // of silently discarding the operator.
  if (clauses.length > 0 || tail.length > 0) {
    clauses.push({ text: tail, connector });
  }
  if (clauses.length === 0) {
    clauses.push({ text: '', connector: 'and' });
  }

  return clauses;
}

/**
 * Whether a matched pattern already expresses the whole sentence as one SpEL
 * expression, so decomposing it would be wrong.
 *
 * `logic` patterns join their operands themselves (`a and b` -> `(a) and (b)`),
 * and `elvis` patterns read a disjunction as a default value
 * (`name or Guest` -> `name ?: 'Guest'`). Both are whole-sentence answers; a
 * comparison pattern that matches a prefix is not.
 */
export function patternExpressesWholeSentence(pattern?: { tags: readonly string[] }): boolean {
  return pattern !== undefined && pattern.tags.some((tag) => tag === 'logic' || tag === 'elvis');
}

/**
 * Whether a matched pattern joins its operands itself (`a and b`, `a or b`).
 *
 * Such a pattern emits raw operand text without grouping by operator
 * precedence, so the caller regroups the input with {@link regroupClauses}.
 * A `not` pattern is not a join.
 */
export function patternJoinsClauses(pattern?: { tags: readonly string[] }): boolean {
  return pattern !== undefined && pattern.tags.some((tag) => tag === 'and' || tag === 'or');
}

/**
 * Re-render a compound sentence from its top-level clauses without converting
 * them, applying the same precedence grouping as {@link decompose}.
 *
 * Returns `null` when there is no top-level connector, which is what happens
 * when a logic pattern matched inside parentheses such as `!(a and b)`; the
 * caller can then refuse instead of emitting unbalanced output.
 */
export function regroupClauses(input: string): string | null {
  const result = decompose(input, (clause) => clause);
  return result === null ? null : result.expression;
}

/**
 * Group clauses so that `and` binds tighter than `or`, matching SpEL's grammar
 * where `or_expression` is a sequence of `and_expression`s.
 *
 * Without this, left-to-right chaining would render `a or b and c` as
 * `(a or b) and c`, which is a different rule.
 */
function groupByPrecedence<T extends { connector: 'and' | 'or' }>(clauses: readonly T[]): T[][] {
  const groups: T[][] = [];
  let current: T[] = [];
  for (const clause of clauses) {
    if (clause.connector === 'or' && current.length > 0) {
      groups.push(current);
      current = [];
    }
    current.push(clause);
  }
  if (current.length > 0) groups.push(current);
  return groups;
}

export interface Decomposition {
  /** The joined expression, with every operand parenthesised. */
  expression: string;
  /** The clause texts, in order. */
  clauses: string[];
}

/**
 * Decompose `input` and convert every clause with `convert`.
 *
 * Returns `null` when the input has no top-level connector — the caller should
 * run its ordinary single-pass conversion instead. Throws
 * {@link UnconvertibleClauseError} when any clause cannot be converted, so a
 * partially understood sentence is never answered with a partial rule.
 */
export function decompose(
  input: string,
  convert: (clause: string) => string | null,
): Decomposition | null {
  const clauses = splitClauses(input);
  if (clauses.length <= 1) return null;

  const unconvertible: string[] = [];
  const resolved = clauses.map((clause) => {
    const expression = clause.text.length === 0 ? null : convert(clause.text);
    if (expression === null) {
      unconvertible.push(clause.text);
      return { ...clause, expression: '' };
    }
    return { ...clause, expression };
  });

  if (unconvertible.length > 0) {
    throw new UnconvertibleClauseError(input, unconvertible);
  }

  const groups = groupByPrecedence(resolved);
  // When an `or` is present the parenthesisation is made explicit, so the
  // emitted rule does not depend on the reader knowing that SpEL binds `and`
  // tighter than `or`.
  const mixed = groups.length > 1;
  const rendered = groups.map((group) => {
    const parts = group.map((clause) => `(${clause.expression})`);
    const joined = parts.join(' and ');
    return mixed && group.length > 1 ? `(${joined})` : joined;
  });

  return {
    expression: rendered.join(' or '),
    clauses: clauses.map((clause) => clause.text),
  };
}
