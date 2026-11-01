# AGENTS.md — working in this repository

This file is for coding agents (Claude Code, Codex, Cursor, humans in a hurry). Keep it short; link out.

## What this is

A **paper-trading** arbitrage platform for Solana and Ethereum: live or simulated venue prices →
fee-aware arbitrage opportunities → strategy gate (ridge regression in prod; regression **or**
LLM-mined rules in dev/beta) → paper execution with simulated latency and fill risk → dashboard.
Read `docs/ARCHITECTURE.md` first. Environment behaviour is in `docs/ENVIRONMENTS.md`, testing in
`docs/TESTING.md`, security in `docs/SECURITY.md`.

## Hard invariants (never break these)

1. **No real money.** There is no signer, no private key type, no `sendTransaction` anywhere. Paper only.
2. **Token amounts are `bigint` in smallest units.** Floats are for display and statistics only.
3. **The LLM never executes.** It proposes `PatternRule`s that are zod-validated, size-capped, and backtested
   before they can gate anything. In `APP_ENV=prod` the `@arb/llm` package is not even loaded.
4. **No silent data substitution in prod.** A down feed is reported as down. Simulated fallback is dev/beta only
   and always badged in the API (`source: 'simulated'`) and the UI.
5. **Secrets only from env / AWS Secrets Manager.** Never commit `.env*`, keys, or fixtures containing keys.
6. **Every external call** (RPC, exchange WS/REST, Anthropic API) goes through retry-with-backoff and a rate
   limiter, and is covered by a test that does not touch the network.

## Layout

`packages/core` (pure logic, no I/O) · `packages/feeds` (adapters, FeedManager) · `packages/llm` (Claude miner) ·
`apps/api` (Fastify REST+WS, orchestrator) · `apps/web` (React dashboard) · `e2e/` (Playwright specs) ·
`infra/cdk` (AWS) · `infra/docker` (image, compose) · `scripts/` (backtest, fixture recorder) ·
`docs/` (design, playbooks in `docs/agents/`, ADRs in `docs/adr/`).
Dependency direction: `core ← feeds ← api → llm → core`; `web` imports `@arb/core/wire` at runtime and
`@arb/core` for types only. Packages export TypeScript source (no `dist`); only the API (esbuild) and the
dashboard (Vite) build.

## Commands (run from repo root)

```
pnpm install            # Node 22, pnpm 10 (pinned in package.json)
pnpm build              # per package: tsc --noEmit (core, feeds, llm), esbuild (api), vite build (web)
pnpm test               # vitest, every project (packages, apps, infra/cdk, scripts); no network
pnpm test:e2e           # Playwright against the dashboard in simulated mode (starts API :8787 + Vite :5173)
pnpm lint && pnpm typecheck && pnpm format:check
pnpm dev                # api (simulated feeds, mock LLM) + web with HMR
pnpm backtest -- --chain solana --seed 42 --minutes 120
```

Per package: `pnpm --filter @arb/core test`.

## Conventions

- TypeScript strict, ESM only, `NodeNext` resolution, explicit `.js` in relative imports, `import type` for types,
  no `any`, no non-null assertions, no `console` in app code (ESLint enforces these).
- Validate every boundary with zod (env, HTTP bodies, WS messages, LLM output, fixtures).
- Tests live next to code as `*.test.ts`; fixtures in `__fixtures__/`. Deterministic: seed every PRNG.
- Small pure functions in `core`; side effects live in `feeds`/`api`. No classes where a function will do.
- Errors: throw typed errors (`class FeedParseError extends FeedError`), never swallow; log with pino, structured.
- Commits: conventional (`feat(core): ...`). One concern per PR.
- When you add a venue, a feature, a rule field, or an endpoint, follow the matching playbook in `docs/agents/`.

## Definition of done for any change

Typecheck + lint + prettier + unit tests pass; new behaviour has a test; `pnpm test:e2e` if the UI or the API
contract changed; docs updated if a contract changed (`docs/ARCHITECTURE.md` §6 for the API, `@arb/core/wire`
for payload types, `docs/ENVIRONMENTS.md` for variables).
