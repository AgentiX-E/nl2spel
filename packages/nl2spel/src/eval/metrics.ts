/**
 * Metric aggregation, reporting and regression gating for the harness.
 */
import type {
  EvalCategory,
  EvalResult,
  EvaluationReport,
  MetricSummary,
  PerturbationKind,
} from './types.js';

function rate(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : numerator / denominator;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index]!;
}

/** Compute the metric summary for one slice of results. */
export function summarizeResults(results: readonly EvalResult[]): MetricSummary {
  let answerCases = 0;
  let refusalCases = 0;
  let answeredAnswerCases = 0;
  let exactMatches = 0;
  let semanticEligible = 0;
  let semanticMatches = 0;
  let refusalCorrect = 0;
  let falseAnswers = 0;
  let answeredTotal = 0;
  let correctAnswered = 0;

  for (const result of results) {
    if (result.expectRefusal) {
      refusalCases += 1;
      if (!result.refused) {
        falseAnswers += 1;
        answeredTotal += 1;
      } else if (result.correct) {
        refusalCorrect += 1;
      }
      continue;
    }
    answerCases += 1;
    if (result.refused) continue;
    answeredAnswerCases += 1;
    answeredTotal += 1;
    if (result.exact) exactMatches += 1;
    if (result.semantic.eligible) {
      semanticEligible += 1;
      if (result.semantic.matched) semanticMatches += 1;
    }
    if (result.correct) correctAnswered += 1;
  }

  const latencies = results.map((result) => result.latencyMs).sort((a, b) => a - b);
  const round3 = (value: number): number => Math.round(value * 1000) / 1000;

  return {
    total: results.length,
    answerCases,
    refusalCases,
    answeredAnswerCases,
    exactMatches,
    exactRate: rate(exactMatches, answerCases),
    semanticEligible,
    semanticMatches,
    semanticRate: rate(semanticMatches, semanticEligible),
    refusalCorrect,
    refusalRecall: rate(refusalCorrect, refusalCases),
    falseAnswers,
    falseAnswerRate: rate(falseAnswers, refusalCases),
    selectiveAccuracy: rate(correctAnswered, answeredTotal),
    coverage: rate(answeredAnswerCases, answerCases),
    p50LatencyMs: round3(percentile(latencies, 0.5)),
    p95LatencyMs: round3(percentile(latencies, 0.95)),
  };
}

function groupBy<T extends string>(
  results: readonly EvalResult[],
  keyOf: (result: EvalResult) => T | undefined,
): Partial<Record<T, MetricSummary>> {
  const buckets = new Map<T, EvalResult[]>();
  for (const result of results) {
    const key = keyOf(result);
    if (key === undefined) continue;
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [result]);
    else bucket.push(result);
  }
  const grouped: Partial<Record<T, MetricSummary>> = {};
  for (const key of [...buckets.keys()].sort()) {
    grouped[key] = summarizeResults(buckets.get(key)!);
  }
  return grouped;
}

/** Build the full report for the corpus and perturbation suites. */
export function buildReport(
  corpusResults: readonly EvalResult[],
  perturbationResults: readonly EvalResult[],
): EvaluationReport {
  return {
    corpus: {
      overall: summarizeResults(corpusResults),
      byCategory: groupBy(corpusResults, (result) => result.category as EvalCategory),
    },
    perturbations: {
      overall: summarizeResults(perturbationResults),
      byKind: groupBy(perturbationResults, (result) => result.kind),
    },
    results: {
      corpus: [...corpusResults],
      perturbations: [...perturbationResults],
    },
  };
}

/** A latency-free metric snapshot stored in `baseline.json`. */
export type BaselineMetrics = Omit<MetricSummary, 'p50LatencyMs' | 'p95LatencyMs'>;

export interface BaselineSnapshot {
  corpus: {
    overall: BaselineMetrics;
    byCategory: Partial<Record<EvalCategory, BaselineMetrics>>;
  };
  perturbations: {
    overall: BaselineMetrics;
    byKind: Partial<Record<PerturbationKind, BaselineMetrics>>;
  };
}

export interface Regression {
  scope: string;
  metric: string;
  baseline: number | null;
  current: number | null;
}

function toBaselineMetrics(summary: MetricSummary): BaselineMetrics {
  return {
    total: summary.total,
    answerCases: summary.answerCases,
    refusalCases: summary.refusalCases,
    answeredAnswerCases: summary.answeredAnswerCases,
    exactMatches: summary.exactMatches,
    exactRate: summary.exactRate,
    semanticEligible: summary.semanticEligible,
    semanticMatches: summary.semanticMatches,
    semanticRate: summary.semanticRate,
    refusalCorrect: summary.refusalCorrect,
    refusalRecall: summary.refusalRecall,
    falseAnswers: summary.falseAnswers,
    falseAnswerRate: summary.falseAnswerRate,
    selectiveAccuracy: summary.selectiveAccuracy,
    coverage: summary.coverage,
  };
}

const HIGHER_IS_BETTER: ReadonlyArray<keyof BaselineMetrics> = [
  'total',
  'answerCases',
  'refusalCases',
  'semanticEligible',
  'exactRate',
  'semanticRate',
  'refusalRecall',
  'selectiveAccuracy',
  'coverage',
];

/** Strip timings so a baseline is reproducible across machines and runs. */
export function createBaseline(report: EvaluationReport): BaselineSnapshot {
  const byCategory: Partial<Record<EvalCategory, BaselineMetrics>> = {};
  for (const [category, summary] of Object.entries(report.corpus.byCategory)) {
    if (summary !== undefined) {
      byCategory[category as EvalCategory] = toBaselineMetrics(summary);
    }
  }
  const byKind: Partial<Record<PerturbationKind, BaselineMetrics>> = {};
  for (const [kind, summary] of Object.entries(report.perturbations.byKind)) {
    if (summary !== undefined) {
      byKind[kind as PerturbationKind] = toBaselineMetrics(summary);
    }
  }
  return {
    corpus: { overall: toBaselineMetrics(report.corpus.overall), byCategory },
    perturbations: { overall: toBaselineMetrics(report.perturbations.overall), byKind },
  };
}

function checkMetrics(
  scope: string,
  baseline: BaselineMetrics,
  current: MetricSummary,
  tolerance: number,
): Regression[] {
  const regressions: Regression[] = [];
  for (const metric of HIGHER_IS_BETTER) {
    const baseValue = baseline[metric];
    if (baseValue === null) continue;
    const currentValue = current[metric];
    if (currentValue === null || currentValue < baseValue - tolerance) {
      regressions.push({ scope, metric, baseline: baseValue, current: currentValue });
    }
  }
  if (baseline.falseAnswerRate !== null) {
    const currentValue = current.falseAnswerRate;
    if (currentValue === null || currentValue > baseline.falseAnswerRate + tolerance) {
      regressions.push({
        scope,
        metric: 'falseAnswerRate',
        baseline: baseline.falseAnswerRate,
        current: currentValue,
      });
    }
  }
  return regressions;
}

function checkGroup<T extends string>(
  scope: string,
  baselineGroup: Partial<Record<T, BaselineMetrics>>,
  currentGroup: Partial<Record<T, MetricSummary>>,
  tolerance: number,
): Regression[] {
  const regressions: Regression[] = [];
  for (const key of Object.keys(baselineGroup).sort()) {
    const baseMetrics = baselineGroup[key as T];
    if (baseMetrics === undefined) continue;
    const currentMetrics = currentGroup[key as T];
    if (currentMetrics === undefined) {
      regressions.push({ scope: `${scope}.${key}`, metric: 'present', baseline: 1, current: 0 });
      continue;
    }
    regressions.push(...checkMetrics(`${scope}.${key}`, baseMetrics, currentMetrics, tolerance));
  }
  return regressions;
}

/** Compare a fresh report against a recorded baseline. */
export function compareToBaseline(
  report: EvaluationReport,
  baseline: BaselineSnapshot,
  tolerance = 1e-9,
): Regression[] {
  return [
    ...checkMetrics('corpus.overall', baseline.corpus.overall, report.corpus.overall, tolerance),
    ...checkGroup('corpus', baseline.corpus.byCategory, report.corpus.byCategory, tolerance),
    ...checkMetrics(
      'perturbations.overall',
      baseline.perturbations.overall,
      report.perturbations.overall,
      tolerance,
    ),
    ...checkGroup(
      'perturbations',
      baseline.perturbations.byKind,
      report.perturbations.byKind,
      tolerance,
    ),
  ];
}

function formatPercent(value: number | null): string {
  return value === null ? 'n/a' : `${(value * 100).toFixed(1)}%`;
}

function formatRow(name: string, summary: MetricSummary): string {
  return [
    name.padEnd(24),
    String(summary.total).padStart(5),
    formatPercent(summary.exactRate).padStart(8),
    formatPercent(summary.semanticRate).padStart(9),
    formatPercent(summary.refusalRecall).padStart(9),
    formatPercent(summary.selectiveAccuracy).padStart(10),
    summary.p50LatencyMs.toFixed(3).padStart(8),
    summary.p95LatencyMs.toFixed(3).padStart(8),
  ].join('  ');
}

const TABLE_HEADER = [
  'Group'.padEnd(24),
  'Cases'.padStart(5),
  'Exact'.padStart(8),
  'Semantic'.padStart(9),
  'Refusal'.padStart(9),
  'Selective'.padStart(10),
  'p50 ms'.padStart(8),
  'p95 ms'.padStart(8),
].join('  ');

/** Render the per-category and per-kind tables as plain text. */
export function formatReport(report: EvaluationReport): string {
  const lines: string[] = [];
  lines.push(`Corpus (${report.corpus.overall.total} cases)`);
  lines.push(TABLE_HEADER);
  for (const [category, summary] of Object.entries(report.corpus.byCategory)) {
    if (summary !== undefined) lines.push(formatRow(category, summary));
  }
  lines.push(formatRow('OVERALL', report.corpus.overall));
  lines.push('');
  lines.push(`Perturbations (${report.perturbations.overall.total} cases)`);
  lines.push(TABLE_HEADER);
  for (const [kind, summary] of Object.entries(report.perturbations.byKind)) {
    if (summary !== undefined) lines.push(formatRow(kind, summary));
  }
  lines.push(formatRow('OVERALL', report.perturbations.overall));
  return lines.join('\n');
}

function formatRegressionValue(metric: string, value: number | null): string {
  if (value === null) return 'n/a';
  if (metric.endsWith('Rate') || metric === 'selectiveAccuracy' || metric === 'coverage') {
    return formatPercent(value);
  }
  return String(value);
}

/** Render regressions as one line each, or an empty string when none exist. */
export function formatRegressions(regressions: readonly Regression[]): string {
  return regressions
    .map(
      (regression) =>
        `${regression.scope}.${regression.metric}: ` +
        `${formatRegressionValue(regression.metric, regression.baseline)} -> ` +
        `${formatRegressionValue(regression.metric, regression.current)}`,
    )
    .join('\n');
}
