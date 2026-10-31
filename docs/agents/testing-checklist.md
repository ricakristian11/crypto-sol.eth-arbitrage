# Testing checklist

Acceptance steps from the project brief → tests that prove them:

| Step | Proof |
|---|---|
| 1. Prices for SOL and ETH update in real time; arbitrage values and fees are shown in the exchange area | `packages/core`: `arbitrage.test.ts`, `fees.test.ts`; `apps/api`: `prices.test.ts` (two snapshots differ), `opportunities.test.ts` (fee breakdown present); e2e `exchange-area.spec.ts` |
| 2. Switch between the two blockchains | `apps/api`: `chain.test.ts`; e2e `chain-switch.spec.ts` (venue list changes, WS `chain_changed`) |
| 3. Simple LLM system finds the best patterns | `packages/llm`: `miner.test.ts` (mocked client, structured output, refusal, budget); `packages/core`: `rules.test.ts`, `backtest.test.ts`; `apps/api`: `patterns.test.ts`; e2e `patterns.spec.ts` (mock provider) |
| 4. Validation, AWS guidance, medium success rate | `scripts/backtest` → `docs/VALIDATION.md` (win rate band asserted in `validation.test.ts`); `infra/cdk`: `synth.test.ts`; `docs/AWS_DEPLOYMENT.md` |

Before a PR: `pnpm typecheck && pnpm lint && pnpm test`; `pnpm test:e2e` if the UI or API contract changed.
No test may hit the network: live adapters are tested with recorded fixtures.
