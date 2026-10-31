# Blockchain and trading-system principles applied here

A reviewer should be able to verify each principle in minutes. The "where" column names the code that enforces it.

| Principle | Why it matters | Where |
|---|---|---|
| **No keys, no signing, no broadcasting** | The only way to lose funds is to hold them. The codebase has no signer type; paper execution is a simulation. | ADR-0002; `packages/core/src/paper/*`; grep for `sendTransaction`/`signTransaction` returns nothing |
| **Integer math for amounts** | Floats cannot represent 1 lamport or 1 wei exactly; rounding errors compound in fees and balances. | `packages/core/src/money.ts` (`bigint`), `fees.ts` (`constantProductOut` in `bigint`) |
| **Explicit decimals per asset** | SOL 9, ETH 18, USDC 6: mixing them silently is the classic off-by-1e3/1e12 bug. | `packages/core/src/tokens.ts`; converters in `money.ts` take `decimals` explicitly |
| **Read-only RPC** | Paper mode needs `eth_call`, fee history and prioritisation fees only. Nothing writes to a chain. | `packages/feeds/src/dex/*` use viem `readContract`/`simulateContract` and kit `rpc.*().send()` reads |
| **Quote staleness** | A price older than a block is not a price. Opportunities ignore quotes beyond `maxQuoteAgeMs`; the UI shows age. | `packages/core/src/arbitrage.ts`, `FeedManager` health |
| **Fees before profit** | Gross spread is a vanity number. Every opportunity carries LP/taker, network, impact and rebalance lines and a breakeven. | `packages/core/src/arbitrage.ts`, dashboard opportunity cards |
| **Execution realism** | Latency, re-pricing, reverts (atomic) and fill failure (competition) decide whether an "opportunity" pays. | `packages/core/src/paper/engine.ts`, `history.ts` `realizeOutcome` |
| **Slippage and deadlines modelled** | Even without sending, the model mirrors `slippageBps`/`otherAmountThreshold` and a deadline (`maxQuoteAgeMs`). | `quotes.ts`, `arbitrage.ts` |
| **Idempotent trade ids** | Replays and reconnects must not double-count. | `paper/engine.ts` deterministic ids |
| **No look-ahead** | A signal that peeks at the future is worthless in production. Features and refits use only data at or before decision time. | `features/compute.ts`, `regression/walkForward.ts`, tests `*lookahead*` |
| **Deterministic simulation** | Reproducible tests and backtests: every random process is seeded. | `rng.ts`, `sim/marketSim.ts` |
| **Rate limits and backoff** | Public RPCs and exchange APIs ban abusers. Every adapter has a limiter and full-jitter backoff. | `packages/feeds/src/util/*` |
| **Circuit breaker on data** | A down feed must not become fabricated data in prod. | `FeedManager` fallback policy; `docs/ENVIRONMENTS.md` |
| **LLM proposes, code decides** | Models hallucinate; schemas and backtests do not. Rules are a closed DSL, validated and scored. | ADR-0004, `packages/llm`, `packages/core/src/rules/*` |
| **Secrets outside the repo** | `.env*` ignored; AWS Secrets Manager in beta/prod; keys never in fixtures. | `.gitignore`, `infra/cdk` |
| **Audit trail** | Every paper trade, gate decision and LLM proposal is logged with ids and timestamps. | API logs (pino), `PaperTrade.gate`, pattern store |
| **Pinned dependencies** | Reproducible builds; supply-chain hygiene. | exact versions in every `package.json`, `pnpm-lock.yaml` |

Further reading used while designing this: Flashbots research on MEV and searcher competition, Jito
documentation on bundles and tips, Uniswap V3 whitepaper (concentrated liquidity and price impact),
Anza documentation on Solana fees and compute budgets.
