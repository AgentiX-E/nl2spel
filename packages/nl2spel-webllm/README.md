# @agentix-e/nl2spel-webllm

> Browser-local LLM Provider for @agentix-e/nl2spel
>
> GBNF grammar generator · 4 optimized models · Zero API cost · WebLLM handles GPU detection natively

[![npm](https://img.shields.io/badge/npm-1.6.0-blue.svg)](https://www.npmjs.com/package/@agentix-e/nl2spel-webllm)
[![API Docs](https://img.shields.io/badge/docs-TypeDoc-blue)](https://agentix-e.github.io/nl2spel/api/nl2spel-webllm/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](../../LICENSE)

---

## API Documentation

→ [nl2spel-webllm API](https://agentix-e.github.io/nl2spel/api/nl2spel-webllm/)

## Model Configurations (4)

| Model | Context | VRAM | Quantization |
|-------|---------|------|--------------|
| Qwen 2.5 1.5B Instruct | 32K | 1.5 GB | q4f16_1 |
| Gemma 2 2B Instruct | 8K | 2.0 GB | q4f16_1 |
| Phi-3 Mini 4K Instruct | 4K | 2.8 GB | q4f16_1 |
| Llama 3.2 3B Instruct | 8K | 3.5 GB | q4f16_1 |

## Quick Start

```typescript
import { NL2SpelEngine } from '@agentix-e/nl2spel';
import { WebLLMProvider, recommendModel } from '@agentix-e/nl2spel-webllm';

const engine = new NL2SpelEngine();

// Auto-select the best model for the current device
const modelName = recommendModel(4);  // 4GB VRAM
// → 'qwen2.5-1.5b' (fastest model that fits)

const provider = new WebLLMProvider({
  model: modelName,
  onProgress: (p) => console.log(`Loading: ${(p.progress * 100).toFixed(0)}%`),
});

await provider.initialize();
engine.registerProvider(provider);

// Zero API cost, local browser inference
const result = await engine.generate('amount > 1000');
```

`generateStream()` yields the complete result as a single chunk; WebLLM's
streaming API is not wired into this provider. `generate()` honours `timeout`
(default 30000 ms) and rejects a hanging engine call with a timeout message;
`maxRetries` defaults to 0 because repeating local inference is expensive, and
when it is raised, failed engine calls are retried with a linear `retryDelayMs`
delay. The package passes the shared `providerContractChecks` suite from
`@agentix-e/nl2spel` with only the engine boundary stubbed, and its 92 tests
include real GBNF grammar generation.

## GBNF Grammar Constraints

`GBNFGenerator` produces a llama.cpp-compatible GBNF grammar from an optional
`ContextSchema`. It is a standalone utility: `@mlc-ai/web-llm` does not currently
accept a grammar parameter, so the provider does not inject the grammar into its
requests.

```typescript
import { GBNFGenerator } from '@agentix-e/nl2spel-webllm';

const gen = new GBNFGenerator({ injectContext: true, restrictTo: 'boolean' });
const grammar = gen.generate({
  root: { name: 'order', type: 'Order', fields: { amount: { type: 'number' } }, methods: {} },
  variables: { user: { type: 'object' } },
  beans: {},
  types: {},
  functions: {},
});

// Use the generated grammar with an engine that accepts llama.cpp GBNF grammars
```

`restrictTo` supports `'expression'` (default), `'boolean'`, `'number'` and
`'string'`; only identifiers declared by the supplied schema are injected.

## Browser Requirements

- WebGPU support (Chrome 113+, Edge 113+, Opera 99+)
- Sufficient VRAM (≥ 1.5 GB)
- HTTPS or localhost environment

## License

MIT © 2025 Agentix-E
