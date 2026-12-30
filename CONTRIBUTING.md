# Contributing to NL2SpEL

## Branch Strategy

- `master` — Stable branch, target for all PR merges
- `feat/*` — Feature development branches
- `fix/*` — Bug fix branches
- `docs/*` — Documentation update branches

## Development Environment

```bash
# Install dependencies
pnpm install

# Build all packages
pnpm build

# Run all tests
pnpm test

# Type check (tsc --noEmit in every package)
pnpm lint

# Format code
pnpm format

# Format check
pnpm format:check
```

## Commit Conventions

Follow [Conventional Commits](https://www.conventionalcommits.org/):

```
feat: add PatternMatcher with built-in patterns
fix: resolve Chinese number parser overflow
docs: update API documentation
test: add 160+ pattern matching tests
chore: configure CI workflow
refactor: extract ValidationPipeline to separate module
```

## Code Quality Requirements

### Testing
- New features must include tests
- Coverage must not drop (target ≥ 95%)
- All tests must pass on both CI and local (local=CI zero drift)
- Synthetic data or mock-only tests are prohibited

### Pre-commit Gates
```bash
# Install husky hooks
pnpm install

# Automatically runs before commit:
# - typecheck (tsc --noEmit in every package)
# - format:check (Prettier)
# - test (only in packages with changed files)
```

### CI Requirements
- Zero warnings, zero errors on CI
- Single ci.yml workflow (lint/typecheck, test/coverage, benchmark, docs, browser test)
- Coverage reports auto-published to GitHub Pages
- TypeDoc API docs auto-published to GitHub Pages

## Performance Requirements

- New pattern latency overhead ≤ 0.1ms
- New template latency overhead ≤ 1ms
- New validation check latency overhead ≤ 2ms

## Package Structure

This project uses a pnpm workspace monorepo:

```
packages/
├── nl2spel/            # Core engine (depends only on @agentix-e/spel-ts at runtime)
├── nl2spel-openai/     # OpenAI-compatible LLM provider
└── nl2spel-webllm/     # Browser-local LLM provider
```

## Release Process

1. Update `CHANGELOG.md`
2. Update version numbers (`packages/*/package.json`)
3. Submit PR to `master`
4. Merge after CI passes
5. Push a `v*` tag (or run the `Release` workflow via `workflow_dispatch`) to publish through npm Trusted Publishing

## Internal Documentation

Non-user-facing documentation — product positioning, competitive analysis, iteration plans,
audit reports and progress reports — lives in the companion repository
[`AgentiX-E/nl2spel-docs`](https://github.com/AgentiX-E/nl2spel-docs). This repository keeps only
external design documentation: `README.md`, `docs/architecture.md`, `docs/user-guide.md`, the
per-package READMEs and `CHANGELOG.md`.

## License

MIT © 2025 Agentix-E
