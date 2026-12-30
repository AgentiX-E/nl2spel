/**
 * Process entry point for the evaluation CLI. Kept separate from `cli.ts` so
 * the test suite can import the command logic without running it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { runEvaluationCli } from './cli.js';

const code = await runEvaluationCli(
  process.argv.slice(2),
  {
    stdout: (text) => process.stdout.write(`${text}\n`),
    stderr: (text) => process.stderr.write(`${text}\n`),
  },
  {
    readFile: (path) => readFileSync(path, 'utf8'),
    writeFile: (path, data) => writeFileSync(path, data, 'utf8'),
  },
);
process.exitCode = code;
