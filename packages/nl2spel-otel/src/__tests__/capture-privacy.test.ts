import { describe, it, expect } from 'vitest';
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { SEMCONV } from '../index.js';
import { ORDER_SCHEMA, STRICT_SCHEMA, createHarness, scriptedProvider } from './test-utils.js';

const SENTINEL = 'SENTINEL_SECRET_42';

describe('OpenTelemetry content capture and privacy', () => {
  it('records inputs, prompts, expressions and model output only with captureContent', async () => {
    const harness = createHarness({ captureContent: true });
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: harness.extensions,
    });
    engine.registerProvider(scriptedProvider('fake', ['#order.amount > 1000']));
    const input = `请帮我判断订单金额是否符合条件 ${SENTINEL}`;
    const result = await engine.generate(input, {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: false,
      telemetry: { requestId: 'req-capture', dimensions: { env: 'prod' } },
    });
    expect(result.expression).toBe('#order.amount > 1000');

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.attributes[SEMCONV.attributes.input]).toBe(input);
    expect(root.attributes[SEMCONV.attributes.expression]).toBe('#order.amount > 1000');

    const chat = harness.span('chat');
    const system = chat.attributes[SEMCONV.genAi.systemInstructions];
    expect(typeof system).toBe('string');
    expect(String(system).length).toBeGreaterThan(0);
    const inputMessages = JSON.parse(String(chat.attributes[SEMCONV.genAi.inputMessages]));
    expect(inputMessages).toEqual([{ role: 'user', content: expect.stringContaining(SENTINEL) }]);
    const outputMessages = JSON.parse(String(chat.attributes[SEMCONV.genAi.outputMessages]));
    expect(outputMessages).toEqual([{ role: 'assistant', content: '#order.amount > 1000' }]);
  });

  it('adds input and prompt content to failure logs and span status when captureContent is on', async () => {
    const harness = createHarness({ captureContent: true });
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: harness.extensions,
    });
    const error = new Error('provider exploded');
    engine.registerProvider(scriptedProvider('bad', [error]));
    const input = `请帮我判断订单金额是否符合条件 ${SENTINEL}`;
    await expect(
      engine.generate(input, {
        contextSchema: ORDER_SCHEMA,
        enableSelfCorrection: false,
        telemetry: { requestId: 'req-capture-fail' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_ALL_PROVIDERS_FAILED' });

    const root = harness.span(SEMCONV.spans.generate);
    expect(root.attributes[SEMCONV.attributes.input]).toBe(input);
    expect(root.status.message).toContain('provider exploded');

    const chat = harness.span('chat');
    const chatInput = JSON.parse(String(chat.attributes[SEMCONV.genAi.inputMessages]));
    expect(chatInput).toEqual([{ role: 'user', content: expect.stringContaining(SENTINEL) }]);

    const llmError = harness.logs().find((log) => log.eventName === SEMCONV.logs.llmError);
    expect(llmError).toBeDefined();
    const llmInput = JSON.parse(String(llmError?.attributes[SEMCONV.genAi.inputMessages]));
    expect(llmInput).toEqual([{ role: 'user', content: expect.stringContaining(SENTINEL) }]);

    const refused = harness.logs().find((log) => log.eventName === SEMCONV.logs.refused);
    expect(refused).toBeDefined();
    expect(refused?.attributes[SEMCONV.attributes.input]).toBe(input);
  });

  it('captures the expression on opt-in validation failure logs', async () => {
    const harness = createHarness({ captureContent: true, logValidationFailures: true });
    const engine = new NL2SpelEngine({ extensions: harness.extensions });
    await expect(
      engine.generate('金额大于1000', {
        contextSchema: STRICT_SCHEMA,
        telemetry: { requestId: 'req-capture-validation' },
      }),
    ).rejects.toMatchObject({ code: 'NL2SPEL_NO_PROVIDER' });
    const validationLog = harness
      .logs()
      .find((log) => log.eventName === SEMCONV.logs.validationFailure);
    expect(validationLog?.attributes[SEMCONV.attributes.expression]).toBe('#amount > 1000');
    const refused = harness.logs().find((log) => log.eventName === SEMCONV.logs.refused);
    expect(refused?.attributes[SEMCONV.attributes.input]).toBe('金额大于1000');
  });

  it('keeps the sentinel out of every signal when captureContent is false', async () => {
    const harness = createHarness();
    const engine = new NL2SpelEngine({
      patternMinConfidence: 1.1,
      templateMinConfidence: 1.1,
      extensions: harness.extensions,
    });
    engine.registerProvider(scriptedProvider('fake', ['#order.amount > 1000']));
    const input = `请帮我判断订单金额是否符合条件 ${SENTINEL}`;
    await engine.generate(input, {
      contextSchema: ORDER_SCHEMA,
      enableSelfCorrection: false,
      telemetry: { requestId: 'req-privacy', dimensions: { env: 'prod' } },
    });
    const resourceMetrics = await harness.collect();
    const serialized = JSON.stringify({
      spans: harness.spans().map((span) => ({
        name: span.name,
        attributes: span.attributes,
        events: span.events,
        status: span.status,
      })),
      logs: harness.logs().map((log) => ({
        eventName: log.eventName,
        body: log.body,
        attributes: log.attributes,
      })),
      metrics: resourceMetrics.scopeMetrics,
    });
    expect(serialized).not.toContain(SENTINEL);
    const root = harness.span(SEMCONV.spans.generate);
    const chat = harness.span('chat');
    expect(root.attributes[SEMCONV.attributes.input]).toBeUndefined();
    expect(root.attributes[SEMCONV.attributes.expression]).toBeUndefined();
    expect(chat.attributes[SEMCONV.genAi.inputMessages]).toBeUndefined();
    expect(chat.attributes[SEMCONV.genAi.outputMessages]).toBeUndefined();
    expect(chat.attributes[SEMCONV.genAi.systemInstructions]).toBeUndefined();
  });
});
