/**
 * Zero-install module resolution for the Microglia host-adapter harness.
 *
 * The harness lives outside the pnpm workspace and outside any package graph:
 * it imports the built public entry points of the pinned nl2spel and Microglia
 * checkouts (including the OpenAI-compatible provider and the `@agentix-e/spel-ts`
 * evaluator for Phase 17 semantic scoring), plus the OpenTelemetry SDK that the
 * nl2spel-otel package already pins as a dev dependency. This hook maps those bare specifiers to the built
 * files on disk so `node --import ./resolve-hooks.mjs run-scripted.ts` runs
 * offline with no `npm install` and no generated `node_modules`.
 *
 * Environment overrides:
 *   NL2SPEL_ROOT   nl2spel checkout root      (default: /workspace/nl2spel)
 *   MICROGLIA_ROOT microglia checkout root    (default: /workspace/microglia)
 */
import { createRequire } from 'node:module';
import { registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const nl2spelRoot = resolve(process.env.NL2SPEL_ROOT ?? '/workspace/nl2spel');
const microgliaRoot = resolve(process.env.MICROGLIA_ROOT ?? '/workspace/microglia');
const otelRequire = createRequire(join(nl2spelRoot, 'packages/nl2spel-otel/package.json'));

const targets = new Map([
  ['@agentix-e/nl2spel', join(nl2spelRoot, 'packages/nl2spel/dist/index.js')],
  ['@agentix-e/nl2spel-otel', join(nl2spelRoot, 'packages/nl2spel-otel/dist/index.js')],
  ['@agentix-e/nl2spel-openai', join(nl2spelRoot, 'packages/nl2spel-openai/dist/index.js')],
  [
    '@agentix-e/spel-ts',
    join(nl2spelRoot, 'packages/nl2spel/node_modules/@agentix-e/spel-ts/dist/index.js'),
  ],
  ['@agentix-e/microglia', join(microgliaRoot, 'packages/microglia/dist/index.js')],
  ['@agentix-e/microglia/memory', join(microgliaRoot, 'packages/microglia/dist/memory/index.js')],
  [
    '@agentix-e/microglia/memory/node',
    join(microgliaRoot, 'packages/microglia/dist/memory/node.js'),
  ],
]);

for (const specifier of [
  '@opentelemetry/api',
  '@opentelemetry/api-logs',
  '@opentelemetry/sdk-trace-base',
  '@opentelemetry/sdk-logs',
  '@opentelemetry/sdk-metrics',
  '@opentelemetry/context-async-hooks',
]) {
  targets.set(specifier, otelRequire.resolve(specifier));
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = targets.get(specifier);
    if (target !== undefined) {
      return { url: pathToFileURL(target).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
