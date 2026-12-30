/**
 * Shared LLMProvider contract, run against the real OpenAI-compatible
 * provider and a local HTTP server that scripts each response.
 *
 * The server is a real socket, so timeouts, aborts, SSE framing and error
 * bodies exercise the same code paths as a remote endpoint without depending
 * on any external service.
 */
import { createServer, type Server } from 'node:http';
import { afterAll, describe, it } from 'vitest';
import {
  providerContractChecks,
  type LLMPrompt,
  type ProviderContractHarness,
  type ProviderContractOutcome,
} from '@agentix-e/nl2spel';
import { OpenAICompatibleProvider } from '../openai-compatible-provider.js';

const API_KEY = 'sk-contract-secret-0123456789abcdef';

const PROMPT: LLMPrompt = {
  system: 'Generate SpEL.',
  user: '金额大于1000',
  contextSchema: {
    root: null,
    variables: {},
    beans: {},
    types: {},
    functions: {},
  },
  examples: [],
};

interface FixtureServer {
  readonly baseURL: string;
  script(outcome: ProviderContractOutcome): void;
  callCount(): number;
  reset(): void;
  close(): Promise<void>;
}

function splitIntoChunks(text: string): string[] {
  const size = Math.max(1, Math.ceil(text.length / 3));
  const chunks: string[] = [];
  for (let index = 0; index < text.length; index += size) {
    chunks.push(text.slice(index, index + size));
  }
  return chunks;
}

async function startFixtureServer(): Promise<FixtureServer> {
  const queue: ProviderContractOutcome[] = [];
  let calls = 0;

  const server: Server = createServer((request, response) => {
    calls += 1;
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      raw += chunk;
    });
    request.on('end', () => {
      const outcome = queue.shift();
      if (outcome === undefined) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'no scripted outcome' } }));
        return;
      }
      if (outcome.kind === 'hang') {
        // Leave the response open; the provider's timeout must abort its side.
        return;
      }
      if (outcome.kind === 'error') {
        response.writeHead(outcome.transient ? 503 : 401, {
          'content-type': 'application/json',
        });
        response.end(JSON.stringify({ error: { message: outcome.message } }));
        return;
      }

      let body: { stream?: boolean } = {};
      try {
        body = JSON.parse(raw) as { stream?: boolean };
      } catch {
        // Non-JSON bodies fall through to the non-streaming response.
      }

      if (body.stream === true) {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const part of splitIntoChunks(outcome.text)) {
          response.write(
            `data: ${JSON.stringify({
              choices: [{ delta: { content: part }, finish_reason: null }],
            })}\n\n`,
          );
        }
        response.write('data: [DONE]\n\n');
        response.end();
        return;
      }

      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          model: 'fixture-model',
          choices: [{ message: { content: outcome.text }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
        }),
      );
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('fixture server did not report a port');
  }

  return {
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    script: (outcome) => queue.push(outcome),
    callCount: () => calls,
    reset: () => {
      queue.length = 0;
      calls = 0;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

const fixture = await startFixtureServer();

afterAll(async () => {
  await fixture.close();
});

const harness: ProviderContractHarness = {
  provider: new OpenAICompatibleProvider({
    custom: {
      name: 'contract-openai',
      baseURL: fixture.baseURL,
      apiKey: API_KEY,
      model: 'fixture-model',
    },
  }),
  unavailable: new OpenAICompatibleProvider({ provider: 'openai', apiKey: '' }),
  prompt: PROMPT,
  secrets: [API_KEY],
  script: (outcome) => fixture.script(outcome),
  callCount: () => fixture.callCount(),
  reset: () => fixture.reset(),
};

describe('OpenAICompatibleProvider — LLMProvider contract', () => {
  for (const check of providerContractChecks(harness)) {
    it(check.name, check.run);
  }
});
