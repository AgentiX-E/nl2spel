/**
 * Semantic oracle for the evaluation harness.
 *
 * The engine reports SpEL strings; the strongest oracle is to evaluate both the
 * generated expression and the reference expression on the same fixture and
 * compare the values. Evaluation uses `@agentix-e/spel-ts` directly. Arrays in
 * fixtures are decorated with the Java collection methods the generated rules
 * use (`contains`, `isEmpty`, `size`) because `spel-ts` resolves methods on
 * the receiver object rather than supporting JS array prototypes.
 */
import { SpelExpressionParser, StandardEvaluationContext } from '@agentix-e/spel-ts';
import type { EvalFixture } from './types.js';

const parser = new SpelExpressionParser();

/** A collection value with the Java methods the engine can emit. */
function wrapFixtureValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    const list = value.map((entry) => wrapFixtureValue(entry));
    Object.defineProperties(list, {
      contains: { value: (element: unknown) => list.includes(element) },
      isEmpty: { value: () => list.length === 0 },
      size: { value: () => list.length },
    });
    return list;
  }
  if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
    const nested: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      nested[key] = wrapFixtureValue(entry);
    }
    return nested;
  }
  return value;
}

/** True when `@agentix-e/spel-ts` can parse the expression. */
export function isParseable(expression: string): boolean {
  if (expression.trim().length === 0) return false;
  try {
    parser.parseExpression(expression);
    return true;
  } catch {
    return false;
  }
}

/**
 * Evaluate an expression against a fixture.
 *
 * Fixture variables are bound both as `#variables` and as root properties, the
 * way a Spring evaluation context typically exposes the order object. `hasRole`
 * and `hasPermission` are root methods backed by the fixture lists.
 */
export function evaluateExpression(expression: string, fixture: EvalFixture = {}): unknown {
  if (!isParseable(expression)) {
    throw new Error(`Expression is not parseable: ${JSON.stringify(expression)}`);
  }
  const variables = fixture.variables ?? {};
  const wrapped: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(variables)) {
    wrapped[name] = wrapFixtureValue(value);
  }
  const root: Record<string, unknown> = {
    ...wrapped,
    hasRole: (role: unknown) => (fixture.roles ?? []).includes(String(role)),
    hasPermission: (permission: unknown) =>
      (fixture.permissions ?? []).includes(String(permission)),
  };
  const context = new StandardEvaluationContext(root);
  for (const [name, value] of Object.entries(wrapped)) {
    context.setVariable(name, value);
  }
  return parser.parseExpression(expression).getValueWithContext(context);
}

/** Deep equality for values returned by `spel-ts`. */
export function semanticEqual(actual: unknown, expected: unknown): boolean {
  if (Object.is(actual, expected)) return true;
  if (actual === null || expected === null) return false;
  if (typeof actual !== 'object' || typeof expected !== 'object') return false;
  if (Array.isArray(actual) || Array.isArray(expected)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
    if (actual.length !== expected.length) return false;
    return actual.every((entry, index) => semanticEqual(entry, expected[index]));
  }
  if (actual instanceof Date || expected instanceof Date) {
    return (
      actual instanceof Date && expected instanceof Date && actual.getTime() === expected.getTime()
    );
  }
  const actualRecord = actual as Record<string, unknown>;
  const expectedRecord = expected as Record<string, unknown>;
  const actualKeys = Object.keys(actualRecord).sort();
  const expectedKeys = Object.keys(expectedRecord).sort();
  if (actualKeys.length !== expectedKeys.length) return false;
  return actualKeys.every(
    (key, index) =>
      key === expectedKeys[index] && semanticEqual(actualRecord[key], expectedRecord[key]),
  );
}

function describeValue(value: unknown): string {
  if (typeof value === 'bigint') return value.toString();
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

export interface SemanticComparison {
  matched: boolean;
  detail?: string;
}

/** Compare the values of a generated and a reference expression on one fixture. */
export function compareSemantics(
  generated: string,
  reference: string,
  fixture: EvalFixture,
): SemanticComparison {
  let actual: unknown;
  try {
    actual = evaluateExpression(generated, fixture);
  } catch (error) {
    return { matched: false, detail: `generated evaluation failed: ${String(error)}` };
  }
  let expected: unknown;
  try {
    expected = evaluateExpression(reference, fixture);
  } catch (error) {
    return { matched: false, detail: `reference evaluation failed: ${String(error)}` };
  }
  if (semanticEqual(actual, expected)) return { matched: true };
  return {
    matched: false,
    detail: `evaluated to ${describeValue(actual)}, expected ${describeValue(expected)}`,
  };
}
