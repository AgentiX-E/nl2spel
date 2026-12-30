import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_INSTRUMENTATION_NAME,
  GEN_AI_DURATION_BUCKETS,
  GEN_AI_TOKEN_BUCKETS,
  OTEL_PACKAGE_VERSION,
  SEMCONV,
  SEMCONV_REVISION,
  resolveOtelOptions,
} from '../index.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = resolve(here, '../..');
const srcRoot = resolve(packageRoot, 'src');

describe('Semantic convention mapping', () => {
  it('matches the pinned snapshot', () => {
    expect(SEMCONV).toMatchInlineSnapshot(`
      {
        "attributes": {
          "accepted": "nl2spel.layer.accepted",
          "confidence": "nl2spel.confidence",
          "decompositionClauses": "nl2spel.decomposition.clauses",
          "decompositionCompound": "nl2spel.decomposition.compound",
          "expression": "nl2spel.expression",
          "failureStage": "nl2spel.failure.stage",
          "hookKind": "nl2spel.hook.kind",
          "hookName": "nl2spel.hook.name",
          "input": "nl2spel.input",
          "layerConfidence": "nl2spel.layer.confidence",
          "llmAttempt": "nl2spel.llm.attempt",
          "llmProviderCount": "nl2spel.llm.provider_count",
          "llmProviders": "nl2spel.llm.providers",
          "matched": "nl2spel.layer.matched",
          "offlineOnly": "nl2spel.offline_only",
          "outcome": "nl2spel.outcome",
          "patternId": "nl2spel.pattern.id",
          "prompt": "nl2spel.prompt",
          "promptAppendedChars": "nl2spel.prompt.appended_chars",
          "promptAttempt": "nl2spel.prompt.attempt",
          "promptEnrichers": "nl2spel.prompt.enrichers",
          "promptPhase": "nl2spel.prompt.phase",
          "promptSkipped": "nl2spel.prompt.skipped",
          "refusalCode": "nl2spel.refusal.code",
          "requestId": "nl2spel.request_id",
          "selfCorrectionAttempts": "nl2spel.self_correction.attempts",
          "selfCorrectionCorrected": "nl2spel.self_correction.corrected",
          "selfCorrectionEnabled": "nl2spel.self_correction.enabled",
          "strategy": "nl2spel.strategy",
          "success": "nl2spel.success",
          "templateName": "nl2spel.template.name",
          "templateUnfilledSlots": "nl2spel.template.unfilled_slots",
          "validationAttempt": "nl2spel.validation.attempt",
          "validationCode": "nl2spel.validation.code",
          "validationEnabled": "nl2spel.validation.enabled",
          "validationErrorCodes": "nl2spel.validation.error.codes",
          "validationErrorCount": "nl2spel.validation.error.count",
          "validationOrigin": "nl2spel.validation.origin",
          "validationStage": "nl2spel.validation.stage",
          "validationValid": "nl2spel.validation.valid",
        },
        "errors": {
          "errorType": "error.type",
          "exceptionMessage": "exception.message",
          "exceptionStacktrace": "exception.stacktrace",
          "exceptionType": "exception.type",
        },
        "events": {
          "clientOperationException": "gen_ai.client.operation.exception",
        },
        "genAi": {
          "finishReasons": "gen_ai.response.finish_reasons",
          "inputMessages": "gen_ai.input.messages",
          "inputTokens": "gen_ai.usage.input_tokens",
          "operationName": "gen_ai.operation.name",
          "outputMessages": "gen_ai.output.messages",
          "outputTokens": "gen_ai.usage.output_tokens",
          "providerName": "gen_ai.provider.name",
          "requestModel": "gen_ai.request.model",
          "responseModel": "gen_ai.response.model",
          "systemInstructions": "gen_ai.system_instructions",
          "tokenType": "gen_ai.token.type",
        },
        "logs": {
          "hookError": "nl2spel.hook.error",
          "llmError": "nl2spel.llm.error",
          "refused": "nl2spel.response.refused",
          "validationFailure": "nl2spel.validation.failure",
        },
        "metrics": {
          "genAiOperationDuration": "gen_ai.client.operation.duration",
          "genAiTokenUsage": "gen_ai.client.token.usage",
          "generationDuration": "nl2spel.generation.duration",
          "generations": "nl2spel.generations",
          "hookErrors": "nl2spel.hook.errors",
          "refusals": "nl2spel.refusals",
          "selfCorrectionAttempts": "nl2spel.self_correction.attempts",
          "validationDuration": "nl2spel.validation.duration",
          "validationFailures": "nl2spel.validation.failures",
        },
        "spans": {
          "chatPrefix": "chat ",
          "decomposition": "nl2spel.decomposition",
          "generate": "nl2spel.generate",
          "pattern": "nl2spel.pattern",
          "promptEnrich": "nl2spel.prompt.enrich",
          "selfCorrection": "nl2spel.self_correction",
          "template": "nl2spel.template",
          "validation": "nl2spel.validation",
        },
        "values": {
          "operationChat": "chat",
          "outcomeCompleted": "completed",
          "outcomeFailed": "failed",
          "strategyLlmApi": "llm-api",
          "strategyNone": "none",
          "tokenTypeInput": "input",
          "tokenTypeOutput": "output",
          "validationAllStages": "all",
        },
      }
    `);
    expect(SEMCONV_REVISION).toBe('genai-2026-12-30');
  });

  it('pins the GenAI histogram bucket boundaries', () => {
    expect(GEN_AI_DURATION_BUCKETS).toMatchInlineSnapshot(`
      [
        0.01,
        0.02,
        0.04,
        0.08,
        0.16,
        0.32,
        0.64,
        1.28,
        2.56,
        5.12,
        10.24,
        20.48,
        40.96,
        81.92,
      ]
    `);
    expect(GEN_AI_TOKEN_BUCKETS).toMatchInlineSnapshot(`
      [
        1,
        4,
        16,
        64,
        256,
        1024,
        4096,
        16384,
        65536,
        262144,
        1048576,
        4194304,
        16777216,
        67108864,
      ]
    `);
  });

  it('keeps every semantic-convention literal inside semconv.ts', () => {
    const files = readdirSync(srcRoot).filter(
      (file) => file.endsWith('.ts') && file !== 'semconv.ts',
    );
    for (const file of files) {
      const source = readFileSync(resolve(srcRoot, file), 'utf8');
      expect(source, file).not.toMatch(/['"`](?:gen_ai|nl2spel)\./);
    }
  });
});

describe('Package options and metadata', () => {
  it('exposes the package version matching package.json', () => {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      version: string;
    };
    expect(OTEL_PACKAGE_VERSION).toBe(manifest.version);
  });

  it('depends only on the OTel API packages and peers on the core package', () => {
    const manifest = JSON.parse(readFileSync(resolve(packageRoot, 'package.json'), 'utf8')) as {
      version: string;
      dependencies: Record<string, string>;
      peerDependencies: Record<string, string>;
    };
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      '@opentelemetry/api',
      '@opentelemetry/api-logs',
    ]);
    expect(manifest.peerDependencies).toEqual({
      '@agentix-e/nl2spel': `>=${manifest.version}`,
    });
  });

  it('resolves defaults when no options are given', () => {
    const resolved = resolveOtelOptions();
    expect(resolved.instrumentationName).toBe('@agentix-e/nl2spel-otel');
    expect(DEFAULT_INSTRUMENTATION_NAME).toBe('@agentix-e/nl2spel-otel');
    expect(resolved.instrumentationVersion).toBe(OTEL_PACKAGE_VERSION);
    expect(resolved.captureContent).toBe(false);
    expect(resolved.logValidationFailures).toBe(false);
    expect(resolved.dimensionAllowlist).toBeUndefined();
    expect(resolved.semconvRevision).toBe(SEMCONV_REVISION);
    expect(resolved.tracerProvider).toBeDefined();
    expect(resolved.meterProvider).toBeDefined();
    expect(resolved.loggerProvider).toBeDefined();
  });

  it('resolves explicit options and rejects an unknown revision', () => {
    const tracerProvider = { getTracer: () => ({}) } as never;
    const meterProvider = { getMeter: () => ({}) } as never;
    const loggerProvider = { getLogger: () => ({}) } as never;
    const resolved = resolveOtelOptions({
      tracerProvider,
      meterProvider,
      loggerProvider,
      instrumentationName: 'custom',
      instrumentationVersion: '1.2.3',
      captureContent: true,
      logValidationFailures: true,
      dimensionAllowlist: ['env', 'region'],
      semconvRevision: SEMCONV_REVISION,
    });
    expect(resolved.tracerProvider).toBe(tracerProvider);
    expect(resolved.meterProvider).toBe(meterProvider);
    expect(resolved.loggerProvider).toBe(loggerProvider);
    expect(resolved.instrumentationName).toBe('custom');
    expect(resolved.instrumentationVersion).toBe('1.2.3');
    expect(resolved.captureContent).toBe(true);
    expect(resolved.logValidationFailures).toBe(true);
    expect(resolved.dimensionAllowlist).toEqual(new Set(['env', 'region']));
    expect(() => resolveOtelOptions({ semconvRevision: 'genai-unknown' })).toThrow(TypeError);
    expect(() => resolveOtelOptions({ semconvRevision: 'genai-unknown' })).toThrow(
      /Unsupported semantic convention revision/,
    );
  });
});
