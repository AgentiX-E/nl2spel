import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.spec.ts'],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json', 'json-summary', 'html'],
      include: ['src/**/*.ts'],
      exclude: [
        'src/**/*.test.ts',
        'src/**/*.spec.ts',
        'src/__tests__/**',
        // Types-only files (no executable code)
        'src/index.ts',
        'src/provider/llm-provider.ts',
        'src/pattern/pattern-definition.ts',
        'src/extensions/types.ts',
        // Harness types and process entry point (no runtime logic to measure)
        'src/eval/types.ts',
        'src/eval/main.ts',
      ],
      thresholds: {
        statements: 95,
        branches: 95,
        functions: 95,
        lines: 95,
      },
    },
  },
});
