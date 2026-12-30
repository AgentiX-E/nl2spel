/**
 * Evaluation runner for the offline pipeline.
 *
 * Each case is executed against the real `NL2SpelEngine` with
 * `offlineOnly: true`. Refusal cases require the engine to throw the recorded
 * refusal class; answer cases are checked for syntax, canonical equality and,
 * when fixtures are present, semantic equivalence with the reference
 * expression.
 */
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';
import { compareSemantics, isParseable } from './oracle.js';
import type {
  EvalCase,
  EvalResult,
  RefusalType,
  ResolvedPerturbationCase,
  SemanticAssessment,
} from './types.js';

/** Canonical form used for exact-match comparison. */
export function normalizeExpression(expression: string): string {
  return expression.trim().replace(/\s+/g, ' ');
}

/** Map an error thrown by the engine to the documented refusal class. */
export function classifyRefusal(error: Error): RefusalType {
  if (error.name === 'UnconvertibleClauseError') return 'unconvertible-clause';
  if (error.message.startsWith('Cannot generate expression offline')) return 'offline-unmatched';
  if (error.message.includes('below the minimum')) return 'confidence-below-minimum';
  return 'other';
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function roundMs(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Evaluate a single case against the engine. */
export async function evaluateCase(engine: NL2SpelEngine, evalCase: EvalCase): Promise<EvalResult> {
  const started = performance.now();
  let expression = '';
  let thrown: Error | undefined;
  try {
    const result = await engine.generate(evalCase.input, { offlineOnly: true });
    expression = result.expression;
  } catch (error) {
    thrown = toError(error);
  }
  const latencyMs = roundMs(performance.now() - started);
  const kind = (evalCase as Partial<ResolvedPerturbationCase>).kind;
  const base = {
    id: evalCase.id,
    category: evalCase.category,
    ...(kind !== undefined ? { kind } : {}),
    input: evalCase.input,
    expectRefusal: evalCase.expectRefusal,
    latencyMs,
  };

  if (evalCase.expectRefusal) {
    if (thrown !== undefined) {
      const refusalType = classifyRefusal(thrown);
      const correct = evalCase.refusalType === undefined || evalCase.refusalType === refusalType;
      return {
        ...base,
        refused: true,
        refusalType,
        parseValid: false,
        exact: false,
        semantic: { eligible: false, matched: false },
        correct,
        ...(correct
          ? {}
          : { detail: `expected refusal ${evalCase.refusalType}, got ${refusalType}` }),
      };
    }
    const answered = expression;
    return {
      ...base,
      refused: false,
      expression: answered,
      parseValid: isParseable(answered),
      exact: false,
      semantic: { eligible: false, matched: false },
      correct: false,
      detail: `expected refusal, but answered ${JSON.stringify(answered)}`,
    };
  }

  if (thrown !== undefined) {
    return {
      ...base,
      refused: true,
      refusalType: classifyRefusal(thrown),
      parseValid: false,
      exact: false,
      semantic: { eligible: false, matched: false },
      correct: false,
      detail: `unexpected refusal: ${thrown.message}`,
    };
  }

  const expressionValue = expression;
  const expected = evalCase.expected ?? '';
  const parseValid = isParseable(expressionValue);
  const exact = normalizeExpression(expressionValue) === normalizeExpression(expected);
  const fixtures = evalCase.fixtures ?? [];
  const semanticEligible = fixtures.length > 0;
  let semantic: SemanticAssessment = { eligible: semanticEligible, matched: !semanticEligible };
  let semanticDetail: string | undefined;
  if (semanticEligible) {
    const reference = evalCase.referenceExpression ?? expected;
    semantic = { eligible: true, matched: true };
    for (const fixture of fixtures) {
      const comparison = compareSemantics(expressionValue, reference, fixture);
      if (!comparison.matched) {
        semantic = { eligible: true, matched: false, detail: comparison.detail };
        semanticDetail = comparison.detail;
        break;
      }
    }
  }

  const correct = parseValid && (semanticEligible ? semantic.matched : exact);
  let detail: string | undefined;
  if (!parseValid) {
    detail = `expression is not parseable: ${JSON.stringify(expressionValue)}`;
  } else if (!correct) {
    detail =
      semanticDetail ??
      `expected ${JSON.stringify(expected)}, got ${JSON.stringify(expressionValue)}`;
  }

  return {
    ...base,
    refused: false,
    expression: expressionValue,
    expected,
    parseValid,
    exact,
    semantic,
    correct,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/** Evaluate an ordered suite of cases with one engine instance. */
export async function evaluateSuite(
  cases: readonly EvalCase[],
  engine: NL2SpelEngine = new NL2SpelEngine(),
): Promise<EvalResult[]> {
  const results: EvalResult[] = [];
  for (const evalCase of cases) {
    results.push(await evaluateCase(engine, evalCase));
  }
  return results;
}
