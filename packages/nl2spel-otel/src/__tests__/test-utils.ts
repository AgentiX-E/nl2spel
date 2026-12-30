import { context } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemoryLogRecordExporter,
  LoggerProvider,
  SimpleLogRecordProcessor,
} from '@opentelemetry/sdk-logs';
import type { ReadableLogRecord } from '@opentelemetry/sdk-logs';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import type {
  DataPoint,
  HistogramMetricData,
  MetricData,
  ResourceMetrics,
  SumMetricData,
} from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import type { ReadableSpan } from '@opentelemetry/sdk-trace-base';
import { createOtelExtensions } from '../adapter.js';
import type { OtelExtensionOptions } from '../options.js';
import type {
  ExtensionConfig,
  LLMCapabilities,
  LLMGenerateOptions,
  LLMPrompt,
  LLMProvider,
  LLMResponse,
} from '@agentix-e/nl2spel';
import type { ContextSchema } from '@agentix-e/spel-ts';

// Async context propagation is required for instrumented provider calls to
// nest under the client span.
context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

export const ORDER_SCHEMA: ContextSchema = {
  root: {
    name: 'order',
    type: 'Order',
    fields: {
      amount: { type: 'number', description: '订单金额' },
      status: { type: 'string', description: '订单状态' },
      paid: { type: 'boolean', description: '是否支付' },
    },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

export const STRICT_SCHEMA: ContextSchema = {
  root: {
    name: 'user',
    type: 'User',
    fields: { name: { type: 'string' } },
    methods: {},
  },
  variables: {},
  beans: {},
  types: {},
  functions: {},
};

export const CAPABILITIES: LLMCapabilities = {
  maxContextTokens: 128000,
  supportsGrammarConstraint: false,
  supportsStreaming: false,
  supportsStructuredOutput: false,
  offlineAvailable: false,
};

export function llmResponse(
  text: string,
  providerName: string,
  overrides: Partial<LLMResponse> = {},
): LLMResponse {
  return {
    text,
    model: 'model-a',
    usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
    latencyMs: 15,
    finishReason: 'stop',
    providerName,
    ...overrides,
  };
}

export interface ScriptedProvider extends LLMProvider {
  readonly calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }>;
}

export type ScriptedStep =
  string | Error | ((prompt: LLMPrompt, options?: LLMGenerateOptions) => LLMResponse);

export function scriptedProvider(
  name: string,
  steps: readonly ScriptedStep[],
  onCall?: (prompt: LLMPrompt, options?: LLMGenerateOptions) => void,
): ScriptedProvider {
  const calls: Array<{ prompt: LLMPrompt; options?: LLMGenerateOptions }> = [];
  let index = 0;
  return {
    name,
    capabilities: CAPABILITIES,
    calls,
    generate: async (prompt, options) => {
      calls.push({ prompt, options });
      onCall?.(prompt, options);
      const step = steps[Math.min(index, steps.length - 1)];
      index += 1;
      if (step instanceof Error) throw step;
      if (typeof step === 'function') return step(prompt, options);
      return llmResponse(step ?? '', name);
    },
    isAvailable: async () => true,
  };
}

export class TestMetricReader extends MetricReader {
  protected async onForceFlush(): Promise<void> {
    // Pull-only test reader: collection happens through collect().
  }

  protected async onShutdown(): Promise<void> {
    // Nothing retained across shutdown.
  }
}

export interface TelemetryHarness {
  readonly options: OtelExtensionOptions;
  readonly extensions: ExtensionConfig;
  readonly spanExporter: InMemorySpanExporter;
  readonly logExporter: InMemoryLogRecordExporter;
  readonly reader: TestMetricReader;
  readonly meterProvider: MeterProvider;
  readonly loggerProvider: LoggerProvider;
  readonly tracerProvider: BasicTracerProvider;
  spans(name?: string): ReadableSpan[];
  span(name: string): ReadableSpan;
  logs(): ReadableLogRecord[];
  collect(): Promise<ResourceMetrics>;
}

export function createHarness(
  overrides: Omit<OtelExtensionOptions, 'tracerProvider' | 'meterProvider' | 'loggerProvider'> = {},
): TelemetryHarness {
  const spanExporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(spanExporter)],
  });
  const reader = new TestMetricReader();
  const meterProvider = new MeterProvider({ readers: [reader] });
  const logExporter = new InMemoryLogRecordExporter();
  const loggerProvider = new LoggerProvider({
    processors: [new SimpleLogRecordProcessor({ exporter: logExporter })],
  });
  const options: OtelExtensionOptions = {
    ...overrides,
    tracerProvider,
    meterProvider,
    loggerProvider,
  };
  const extensions = createOtelExtensions(options);
  const spans = (name?: string): ReadableSpan[] => {
    const finished = spanExporter.getFinishedSpans();
    return name === undefined ? finished : finished.filter((span) => span.name === name);
  };
  return {
    options,
    extensions,
    spanExporter,
    logExporter,
    reader,
    meterProvider,
    loggerProvider,
    tracerProvider,
    spans,
    span(name: string): ReadableSpan {
      const found = spans(name);
      if (found.length !== 1) {
        throw new Error(`Expected exactly one ${name} span, found ${found.length}`);
      }
      return found[0]!;
    },
    logs: () => logExporter.getFinishedLogRecords(),
    collect: async () => (await reader.collect()).resourceMetrics,
  };
}

export function metric(resourceMetrics: ResourceMetrics, name: string): MetricData | undefined {
  for (const scopeMetrics of resourceMetrics.scopeMetrics) {
    for (const candidate of scopeMetrics.metrics) {
      if (candidate.descriptor.name === name) return candidate;
    }
  }
  return undefined;
}

export function sumMetric(resourceMetrics: ResourceMetrics, name: string): DataPoint<number>[] {
  const found = metric(resourceMetrics, name) as SumMetricData | undefined;
  return found?.dataPoints ?? [];
}

export function histogramMetric(
  resourceMetrics: ResourceMetrics,
  name: string,
): DataPoint<HistogramMetricData['dataPoints'][number]['value']>[] {
  const found = metric(resourceMetrics, name) as HistogramMetricData | undefined;
  return found?.dataPoints ?? [];
}

export function findPoint<T extends { attributes: Record<string, unknown> }>(
  points: readonly T[],
  attributes: Record<string, unknown>,
): T {
  const match = points.find((point) => {
    for (const [key, value] of Object.entries(attributes)) {
      const actual = point.attributes[key];
      if (
        Array.isArray(value) ? JSON.stringify(actual) !== JSON.stringify(value) : actual !== value
      ) {
        return false;
      }
    }
    return true;
  });
  if (!match) {
    throw new Error(
      `No data point matching ${JSON.stringify(attributes)} in ${JSON.stringify(points)}`,
    );
  }
  return match;
}
