/**
 * Shared types for the offline evaluation harness.
 *
 * The harness lives in `src/eval` so it is type-checked, linted and covered by
 * the same quality gate as the engine, but it is not exported from the package
 * entry point: it is a development-time oracle, not a runtime dependency.
 */

export type EvalCategory =
  | 'comparison'
  | 'range'
  | 'logical-composition'
  | 'collection-membership'
  | 'null-empty'
  | 'boolean'
  | 'method-invocation'
  | 'type-reference'
  | 'bean-variable'
  | 'question-form'
  | 'ambiguous'
  | 'unconvertible';

export type PerturbationKind =
  'whitespace' | 'punctuation' | 'synonyms' | 'word-order' | 'mixed-language' | 'particles';

export type RefusalType =
  'unconvertible-clause' | 'offline-unmatched' | 'confidence-below-minimum' | 'other';

/** Runtime values used to compare generated and reference expressions. */
export interface EvalFixture {
  /** `#variable` bindings, also exposed as properties of the root object. */
  variables?: Record<string, unknown>;
  /** Roles visible to the `hasRole('...')` root method. */
  roles?: string[];
  /** Permissions visible to the `hasPermission('...')` root method. */
  permissions?: string[];
}

/** One golden case for the offline (pattern + template) pipeline. */
export interface EvalCase {
  id: string;
  category: EvalCategory;
  input: string;
  /** Canonical SpEL expected for an answer case. */
  expected?: string;
  /** Alternative reference used for semantic comparison; defaults to `expected`. */
  referenceExpression?: string;
  /** True when the pipeline must refuse rather than answer. */
  expectRefusal: boolean;
  /** Refusal class that must be thrown when `expectRefusal` is true. */
  refusalType?: RefusalType;
  /** Contexts on which generated and reference expressions must agree. */
  fixtures?: EvalFixture[];
  tags?: string[];
  notes?: string;
}

/** A perturbation declared in `eval/perturbations.json`. */
export interface PerturbationCase {
  id: string;
  sourceId: string;
  kind: PerturbationKind;
  input: string;
}

/** A perturbation with its expectations inherited from a base corpus case. */
export interface ResolvedPerturbationCase extends EvalCase {
  sourceId: string;
  kind: PerturbationKind;
}

export interface SemanticAssessment {
  eligible: boolean;
  matched: boolean;
  detail?: string;
}

export interface EvalResult {
  id: string;
  category: EvalCategory;
  kind?: PerturbationKind;
  input: string;
  expectRefusal: boolean;
  /** True when the engine threw instead of returning an expression. */
  refused: boolean;
  refusalType?: RefusalType;
  expected?: string;
  expression?: string;
  parseValid: boolean;
  exact: boolean;
  semantic: SemanticAssessment;
  /** Final correctness used by selective accuracy. */
  correct: boolean;
  detail?: string;
  latencyMs: number;
}

export interface MetricSummary {
  total: number;
  answerCases: number;
  refusalCases: number;
  /** Answer cases that produced an expression. */
  answeredAnswerCases: number;
  exactMatches: number;
  exactRate: number | null;
  semanticEligible: number;
  semanticMatches: number;
  semanticRate: number | null;
  refusalCorrect: number;
  refusalRecall: number | null;
  /** Refusal cases that were answered with an expression. */
  falseAnswers: number;
  falseAnswerRate: number | null;
  selectiveAccuracy: number | null;
  coverage: number | null;
  p50LatencyMs: number;
  p95LatencyMs: number;
}

export interface EvaluationReport {
  corpus: {
    overall: MetricSummary;
    byCategory: Partial<Record<EvalCategory, MetricSummary>>;
  };
  perturbations: {
    overall: MetricSummary;
    byKind: Partial<Record<PerturbationKind, MetricSummary>>;
  };
  results: {
    corpus: EvalResult[];
    perturbations: EvalResult[];
  };
}
