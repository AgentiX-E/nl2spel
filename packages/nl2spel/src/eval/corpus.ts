/**
 * Corpus loading and validation for the evaluation harness.
 *
 * Every case is validated eagerly so a malformed dataset fails with a precise
 * message instead of silently scoring as a mismatch. Unknown fields are
 * rejected: a typo such as `expcted` would otherwise turn an expected answer
 * into an accidental refusal case.
 */
import type {
  EvalCase,
  EvalCategory,
  EvalFixture,
  PerturbationCase,
  PerturbationKind,
  RefusalType,
  ResolvedPerturbationCase,
} from './types.js';
import { isParseable } from './oracle.js';

export const EVAL_CATEGORIES: readonly EvalCategory[] = [
  'comparison',
  'range',
  'logical-composition',
  'collection-membership',
  'null-empty',
  'boolean',
  'method-invocation',
  'type-reference',
  'bean-variable',
  'question-form',
  'ambiguous',
  'unconvertible',
];

export const PERTURBATION_KINDS: readonly PerturbationKind[] = [
  'whitespace',
  'punctuation',
  'synonyms',
  'word-order',
  'mixed-language',
  'particles',
];

export const REFUSAL_TYPES: readonly RefusalType[] = [
  'unconvertible-clause',
  'offline-unmatched',
  'confidence-below-minimum',
  'other',
];

const CATEGORY_SET = new Set<string>(EVAL_CATEGORIES);
const KIND_SET = new Set<string>(PERTURBATION_KINDS);
const REFUSAL_SET = new Set<string>(REFUSAL_TYPES);

const CASE_KEYS = new Set([
  'id',
  'category',
  'input',
  'expected',
  'referenceExpression',
  'expectRefusal',
  'refusalType',
  'fixtures',
  'tags',
  'notes',
]);
const FIXTURE_KEYS = new Set(['variables', 'roles', 'permissions']);
const PERTURBATION_KEYS = new Set(['id', 'sourceId', 'kind', 'input']);

/** Raised when the corpus or perturbation file does not follow the schema. */
export class CorpusValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CorpusValidationError';
  }
}

function fail(message: string): never {
  throw new CorpusValidationError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) fail(`${label}: expected an object.`);
  return value;
}

function assertKnownKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) fail(`${label}: unknown field '${key}'.`);
  }
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string') fail(`${label}: expected a string.`);
  return value;
}

function assertNonEmptyString(value: unknown, label: string): string {
  const text = assertString(value, label);
  if (text.trim().length === 0) fail(`${label}: must not be empty.`);
  return text;
}

function assertStringArray(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) fail(`${label}: expected an array of strings.`);
  return value.map((entry, index) => assertString(entry, `${label}[${index}]`));
}

function parseFixture(value: unknown, label: string): EvalFixture {
  const record = assertRecord(value, label);
  assertKnownKeys(record, FIXTURE_KEYS, label);
  if (!('variables' in record) && !('roles' in record) && !('permissions' in record)) {
    fail(`${label}: expected at least one of variables, roles or permissions.`);
  }
  const fixture: EvalFixture = {};
  if ('variables' in record) {
    const variables = record['variables'];
    if (!isRecord(variables)) fail(`${label}.variables: expected an object.`);
    fixture.variables = variables;
  }
  if ('roles' in record) {
    fixture.roles = assertStringArray(record['roles'], `${label}.roles`);
  }
  if ('permissions' in record) {
    fixture.permissions = assertStringArray(record['permissions'], `${label}.permissions`);
  }
  return fixture;
}

function parseFixtures(value: unknown, label: string): EvalFixture[] {
  if (!Array.isArray(value) || value.length === 0) {
    fail(`${label}: expected a non-empty array of fixtures.`);
  }
  return value.map((entry, index) => parseFixture(entry, `${label}[${index}]`));
}

function assertParseableExpression(expression: string, label: string): void {
  if (!isParseable(expression)) {
    fail(`${label}: generated expectations must be valid SpEL, got ${JSON.stringify(expression)}.`);
  }
}

function parseCase(value: unknown, index: number, ids: Set<string>): EvalCase {
  const label = `cases[${index}]`;
  const record = assertRecord(value, label);
  assertKnownKeys(record, CASE_KEYS, label);

  const id = assertNonEmptyString(record['id'], `${label}.id`);
  if (ids.has(id)) fail(`${label}.id: duplicate id '${id}'.`);
  ids.add(id);

  const category = assertString(record['category'], `${label}.category`);
  if (!CATEGORY_SET.has(category)) {
    fail(`${label}.category: unknown category '${category}'.`);
  }

  const input = assertString(record['input'], `${label}.input`);
  const expectRefusal = record['expectRefusal'] ?? false;
  if (typeof expectRefusal !== 'boolean') {
    fail(`${label}.expectRefusal: expected a boolean.`);
  }

  const tags = 'tags' in record ? assertStringArray(record['tags'], `${label}.tags`) : undefined;
  const notes = 'notes' in record ? assertString(record['notes'], `${label}.notes`) : undefined;

  if (expectRefusal) {
    if ('expected' in record || 'referenceExpression' in record) {
      fail(`${label}: a refusal case must not declare an expected expression.`);
    }
    if ('fixtures' in record) {
      fail(`${label}: a refusal case must not declare fixtures.`);
    }
    const refusalType =
      'refusalType' in record
        ? assertString(record['refusalType'], `${label}.refusalType`)
        : undefined;
    if (refusalType !== undefined && !REFUSAL_SET.has(refusalType)) {
      fail(`${label}.refusalType: unknown refusal type '${refusalType}'.`);
    }
    return {
      id,
      category: category as EvalCategory,
      input,
      expectRefusal: true,
      ...(refusalType !== undefined ? { refusalType: refusalType as RefusalType } : {}),
      ...(tags !== undefined ? { tags } : {}),
      ...(notes !== undefined ? { notes } : {}),
    };
  }

  if ('refusalType' in record) {
    fail(`${label}: refusalType is only valid when expectRefusal is true.`);
  }
  if (!('expected' in record)) {
    fail(`${label}: an answer case must declare expected.`);
  }
  const expected = assertNonEmptyString(record['expected'], `${label}.expected`);
  assertParseableExpression(expected, `${label}.expected`);

  const referenceExpression =
    'referenceExpression' in record
      ? assertNonEmptyString(record['referenceExpression'], `${label}.referenceExpression`)
      : undefined;
  if (referenceExpression !== undefined) {
    assertParseableExpression(referenceExpression, `${label}.referenceExpression`);
  }

  const fixtures =
    'fixtures' in record ? parseFixtures(record['fixtures'], `${label}.fixtures`) : undefined;

  return {
    id,
    category: category as EvalCategory,
    input,
    expected,
    expectRefusal: false,
    ...(referenceExpression !== undefined ? { referenceExpression } : {}),
    ...(fixtures !== undefined ? { fixtures } : {}),
    ...(tags !== undefined ? { tags } : {}),
    ...(notes !== undefined ? { notes } : {}),
  };
}

/** Validate a parsed corpus JSON document. */
export function parseCorpus(raw: unknown): EvalCase[] {
  if (!Array.isArray(raw)) fail('corpus: expected an array of cases.');
  if (raw.length === 0) fail('corpus: must contain at least one case.');
  const ids = new Set<string>();
  return raw.map((entry, index) => parseCase(entry, index, ids));
}

/** Validate a parsed perturbation document against an already validated corpus. */
export function parsePerturbations(
  raw: unknown,
  corpus: readonly EvalCase[],
): ResolvedPerturbationCase[] {
  if (!Array.isArray(raw)) fail('perturbations: expected an array of cases.');
  if (raw.length === 0) fail('perturbations: must contain at least one case.');
  const casesById = new Map(corpus.map((entry) => [entry.id, entry]));
  const ids = new Set<string>();
  const resolved: ResolvedPerturbationCase[] = [];

  raw.forEach((value, index) => {
    const label = `perturbations[${index}]`;
    const record = assertRecord(value, label);
    assertKnownKeys(record, PERTURBATION_KEYS, label);

    const id = assertNonEmptyString(record['id'], `${label}.id`);
    if (ids.has(id) || casesById.has(id)) {
      fail(`${label}.id: duplicate id '${id}'.`);
    }
    ids.add(id);

    const sourceId = assertNonEmptyString(record['sourceId'], `${label}.sourceId`);
    const source = casesById.get(sourceId);
    if (source === undefined) {
      fail(`${label}.sourceId: unknown source case '${sourceId}'.`);
    }

    const kind = assertString(record['kind'], `${label}.kind`);
    if (!KIND_SET.has(kind)) fail(`${label}.kind: unknown perturbation kind '${kind}'.`);

    const input = assertString(record['input'], `${label}.input`);
    if (input === source.input) {
      fail(`${label}.input: perturbation must change the source input.`);
    }

    const perturbation: PerturbationCase = {
      id,
      sourceId,
      kind: kind as PerturbationKind,
      input,
    };
    resolved.push({
      ...source,
      id: perturbation.id,
      input: perturbation.input,
      sourceId: perturbation.sourceId,
      kind: perturbation.kind,
    });
  });

  return resolved;
}

/** Parse a JSON document with a labelled error message. */
export function parseJsonDocument(text: string, label: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    fail(`${label}: invalid JSON (${String(error)}).`);
  }
}
