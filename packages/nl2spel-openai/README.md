# @agentix-e/nl2spel-openai

> OpenAI-compatible LLM Provider for @agentix-e/nl2spel
>
> 7 preset providers · Custom API support · Streaming output · 80 tests (+17 optional live integration tests)

[![npm](https://img.shields.io/badge/npm-1.5.0-blue.svg)](https://www.npmjs.com/package/@agentix-e/nl2spel-openai)
[![API Docs](https://img.shields.io/badge/docs-TypeDoc-blue)](https://agentix-e.github.io/nl2spel/api/nl2spel-openai/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

---

## API Documentation

→ [nl2spel-openai API](https://agentix-e.github.io/nl2spel/api/nl2spel-openai/)

## Preset Providers (7)

| Provider | Model | Context | Streaming |
|----------|-------|---------|-----------|
| OpenAI | gpt-4o-mini | 128K | ✅ |
| DeepSeek | deepseek-chat | 64K (64000) | ✅ |
| GLM (Zhipu) | glm-4-flash | 128K | ✅ |
| Copilot | gpt-4o | 128K | ✅ |
| Hunyuan (Tencent) | hunyuan-lite | 32K (32000) | ✅ |
| MiniMax | abab6.5s-chat | 32K (32768) | ✅ |
| Kimi | moonshot-v1-8k | 8K (8192) | ✅ |

## Quick Start

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { OpenAICompatibleProvider } from '@agentix-e/nl2spel-openai';

const engine = new NL2SpelEngine();

// OpenAI
engine.registerProvider(new OpenAICompatibleProvider({
  provider: 'openai',
  apiKey: process.env.OPENAI_API_KEY!,
}));

// DeepSeek (best value)
engine.registerProvider(new OpenAICompatibleProvider({
  provider: 'deepseek',
  apiKey: process.env.DEEPSEEK_API_KEY!,
}));

// Custom API
engine.registerProvider(new OpenAICompatibleProvider({
  custom: {
    name: 'my-llm',
    baseURL: 'https://my-llm.example.com/v1',
    apiKey: process.env.MY_LLM_API_KEY!,
    model: 'my-model-v1',
  },
}));
```

Keep API keys in environment variables or a secret store; never commit them.

## Multi-Provider Fallback

Providers are tried in registry order: offline-capable providers first, then
lower user-assigned priority, then registration order. Pass `preferredProvider`
per call to try one first.

```typescript
engine.registerProvider(new OpenAICompatibleProvider({ provider: 'openai', apiKey: '...' }));
engine.registerProvider(new OpenAICompatibleProvider({ provider: 'deepseek', apiKey: '...' }));

const result = await engine.generate('一个需要理解的复杂规则', {
  preferredProvider: 'deepseek',
});
```

Non-retryable HTTP errors (for example 401) fail immediately; transport errors,
408, 429 and 5xx responses are retried up to `maxRetries` (default 2). A request
that exceeds `timeout` (default 30000 ms) is aborted and rejected with a timeout
message, and `retryDelayMs` (default 1000) sets the base delay between attempts.
Error messages redact the configured API key even when a backend echoes it.

The package passes the shared `providerContractChecks` suite from
`@agentix-e/nl2spel` against a local HTTP fixture, so timeouts abort real sockets
and streaming exercises SSE framing. When `DEEPSEEK_API_KEY` is present, 17 live
DeepSeek integration tests also run (CI injects the organisation secret).

See [the security guide](../../docs/security.md) for how to evaluate a generated
expression safely.

## License

MIT © 2025 Agentix-E
