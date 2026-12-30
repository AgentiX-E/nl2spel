/**
 * Command-line entry logic for the evaluation harness.
 *
 * Dependencies are injected so the command can be tested without process I/O:
 * `main.ts` wires `node:fs` and `process.stdout`/`stderr` to it.
 */
import { NL2SpelEngine } from '../engine/nl2spel-engine.js';
import {
  parseCorpus,
  parseJsonDocument,
  parsePerturbations,
  CorpusValidationError,
} from './corpus.js';
import {
  buildReport,
  compareToBaseline,
  createBaseline,
  formatRegressions,
  formatReport,
  type BaselineSnapshot,
} from './metrics.js';
import { evaluateSuite } from './runner.js';
import type { EvalResult } from './types.js';

export interface CliIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliDependencies {
  readFile: (path: string) => string;
  writeFile: (path: string, data: string) => void;
}

export interface ParsedCliArgs {
  corpusPath: string;
  perturbationsPath: string;
  baselinePath?: string;
  writeBaselinePath?: string;
}

function usageError(message: string): never {
  throw new Error(
    `${message} Usage: eval <corpus.json> <perturbations.json> ` +
      '[--baseline <baseline.json>] [--write-baseline <baseline.json>]',
  );
}

/** Parse positional paths and the two baseline flags. */
export function parseCliArgs(args: readonly string[]): ParsedCliArgs {
  const positional: string[] = [];
  let baselinePath: string | undefined;
  let writeBaselinePath: string | undefined;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === '--baseline' || arg === '--write-baseline') {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--')) {
        usageError(`${arg} requires a path.`);
      }
      index += 1;
      if (arg === '--baseline') baselinePath = value;
      else writeBaselinePath = value;
      continue;
    }
    if (arg.startsWith('-')) usageError(`Unknown option '${arg}'.`);
    positional.push(arg);
  }

  if (positional.length !== 2) {
    usageError(`Expected two positional paths, received ${positional.length}.`);
  }
  return {
    corpusPath: positional[0]!,
    perturbationsPath: positional[1]!,
    ...(baselinePath !== undefined ? { baselinePath } : {}),
    ...(writeBaselinePath !== undefined ? { writeBaselinePath } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseBaseline(text: string, label: string): BaselineSnapshot {
  const raw = parseJsonDocument(text, label);
  if (
    !isRecord(raw) ||
    !isRecord(raw['corpus']) ||
    !isRecord(raw['perturbations']) ||
    !isRecord(raw['corpus']['overall']) ||
    !isRecord(raw['perturbations']['overall'])
  ) {
    throw new CorpusValidationError(`${label}: not a baseline snapshot.`);
  }
  return raw as unknown as BaselineSnapshot;
}

function printFailures(results: readonly EvalResult[], io: CliIO): void {
  const failed = results.filter((result) => !result.correct);
  if (failed.length === 0) return;
  io.stderr(`${failed.length} case(s) failed:`);
  for (const result of failed) {
    // evaluateCase records a detail for every incorrect result.
    io.stderr(`  ${result.id}: ${result.detail!}`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Run the evaluation command and return its process exit code. */
export async function runEvaluationCli(
  args: readonly string[],
  io: CliIO,
  deps: CliDependencies,
): Promise<number> {
  try {
    const parsed = parseCliArgs(args);
    const corpus = parseCorpus(
      parseJsonDocument(deps.readFile(parsed.corpusPath), parsed.corpusPath),
    );
    const perturbations = parsePerturbations(
      parseJsonDocument(deps.readFile(parsed.perturbationsPath), parsed.perturbationsPath),
      corpus,
    );

    const engine = new NL2SpelEngine();
    const corpusResults = await evaluateSuite(corpus, engine);
    const perturbationResults = await evaluateSuite(perturbations, engine);
    const report = buildReport(corpusResults, perturbationResults);
    io.stdout(formatReport(report));

    if (parsed.writeBaselinePath !== undefined) {
      printFailures([...corpusResults, ...perturbationResults], io);
      const failedCount = [...corpusResults, ...perturbationResults].filter(
        (result) => !result.correct,
      ).length;
      if (failedCount > 0) return 1;
      deps.writeFile(
        parsed.writeBaselinePath,
        `${JSON.stringify(createBaseline(report), null, 2)}\n`,
      );
      io.stdout(`Baseline written to ${parsed.writeBaselinePath}.`);
      return 0;
    }

    if (parsed.baselinePath === undefined) {
      printFailures([...corpusResults, ...perturbationResults], io);
      const failedCount = [...corpusResults, ...perturbationResults].filter(
        (result) => !result.correct,
      ).length;
      if (failedCount > 0) return 1;
      io.stdout('All cases passed.');
      return 0;
    }

    const baseline = parseBaseline(deps.readFile(parsed.baselinePath), parsed.baselinePath);
    const regressions = compareToBaseline(report, baseline);
    if (regressions.length > 0) {
      printFailures([...corpusResults, ...perturbationResults], io);
      io.stderr('Evaluation regressed against the baseline:');
      io.stderr(formatRegressions(regressions));
      return 1;
    }
    printFailures([...corpusResults, ...perturbationResults], io);
    io.stdout('No regressions against the baseline.');
    return 0;
  } catch (error) {
    io.stderr(`Error: ${errorMessage(error)}`);
    return 1;
  }
}
