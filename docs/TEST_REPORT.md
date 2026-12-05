# Test report: end-to-end verification, 2026-12-05

This is the record of one full verification pass over the repository: every automated level, the
first runs ever against the real venues, the first build and boot of the Docker image, and the first
CI runs on GitHub. It lists what was run, the result, what each level found, and what was not tested.
How to run each level yourself is in [TESTING.md](TESTING.md).

## 1. Results

| Level                         | What ran                                                                                              | Result                                               |
| ----------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Static gate                   | `pnpm typecheck`, `pnpm lint`, `pnpm format:check`                                                    | pass                                                 |
| Unit and integration          | `pnpm test` (core, feeds, llm, api, web, infra/cdk, scripts)                                          | 87 files, 708 tests pass; 7 opt-in live skipped      |
| Build                         | `pnpm build` (tsc for the packages, esbuild for the API, Vite for the dashboard)                      | pass                                                 |
| Browser end to end            | `pnpm test:e2e` (Chromium, real API and dashboard, simulated feeds)                                   | 6 specs, 17 tests pass, no retries                   |
| API black box, dev            | every REST route, error code and WebSocket close code of ARCHITECTURE §6 against a running server     | 52 of 52 checks                                      |
| API black box, prod build     | the same against `node dist/server.js` with `APP_ENV=prod` (LLM routes 403, package not loaded, HSTS) | 46 of 46 checks                                      |
| Live venues                   | `LIVE_FEEDS=1` smoke suite against the real exchanges, pools and RPC nodes                            | 6 of 6 after two fixes (§2.1)                        |
| Live, whole application       | API with `FEEDS=live`, dashboard in a browser on real prices, both chains                             | all 14 venue feeds `live`, no console errors         |
| Replay                        | a recorded live Solana session replayed at 20× through the API                                        | quotes badged `replay`, recorded quote age kept      |
| Docker image                  | `docker build` of `infra/docker/Dockerfile`, then `scripts/docker-smoke.sh`                           | healthy, non-root, read-only root, after a fix       |
| CI on GitHub                  | `.github/workflows/ci.yml` on GitHub-hosted runners                                                   | all three jobs pass after one fix (§2.3)             |
| Validation report             | `pnpm backtest -- --write-docs` (6 seeds, 2 chains, 120 simulated minutes)                            | Solana mean win rate 53.9 %, inside the 50–65 % band |
| Backtest CLI at a coarse tick | `pnpm backtest -- --chain ethereum --minutes 10 --tick-ms 12000`                                      | exits 0 (used to throw, §2.4)                        |

## 2. What the new levels found

Everything below was invisible to the test suite as it stood (522 tests, all green): the adapters
had only ever met fixtures written from documentation, the image had never been built, and there was
no CI.

### 2.1 Live venues (never run before)

| Finding                                                                                                                                                                                                             | Fix                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Meteora pool discovery never found SOL/USDC: the real API nests mints under `token_x` / `token_y` and fees under `pool_config`, and returns 10 of about 138 000 pools per page                                      | request filtered by exact mint and sorted by TVL; parser follows the API's OpenAPI document; a recorded response is a fixture |
| Every per-DEX Orca quote from Jupiter answered HTTP 400: Jupiter's label for the Whirlpool program is `Whirlpool`, not `Orca Whirlpool`                                                                             | labels are looked up by program id at boot, with the served names as fallback                                                 |
| A keyless Jupiter poller (one cycle every 16 s) was shown as `stale` most of the time                                                                                                                               | health thresholds follow the adapter's own request cycle; the arbitrage scan still ignores any quote older than 5 s           |
| On real, one-directional flow the Solana paper ledger stopped trading after five fills: each fill was charged a rebalancing cost, but inventory was never moved back, so Binance was left with 0.09 of its 86.7 SOL | a filled inventory trade is rebalanced in the same settlement; a 200-trade one-way test and a conservation test pin it        |
| The documented multi-value filter of the Meteora API (`token_x=[a\|b]`) matches nothing on the live service                                                                                                         | not used; noted next to the request URL                                                                                       |

After the fixes: Binance, Coinbase and Kraken streamed over WebSocket (a dropped Coinbase socket
reconnected by itself), Raydium, Orca and Meteora priced SOL within 0.1 % of each other from on-chain
accounts, Jupiter returned the aggregator quote and all three per-DEX quotes, and the four Ethereum
DEX venues quoted within 2 % of each other. With real prices the gate found almost nothing worth
taking (the best opportunity was around −7 bps net), which is the honest picture for a retail-fee
searcher and is what the dashboard showed.

### 2.2 Docker image (never built before)

| Finding                                                                                                                                                 | Fix                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `docker compose up` exited at boot: `APP_ENV=dev` asked for the `pino-pretty` log transport, a devDependency that the production image does not contain | the logger uses the pretty transport only where it is installed, JSON otherwise |
| Three log lines carried the `env` key twice (invalid for strict JSON consumers)                                                                         | the duplicate field is gone; a test parses the boot line                        |

The image then ran healthy as uid 999 on a read-only root filesystem and passed the same 52-check
probe as the dev server.

### 2.3 CI on GitHub (did not exist)

The first runs passed the gate job and the Docker job and failed the browser job: in the CI
container `localhost` is IPv6, so Vite listened on `::1` while Playwright waited on `127.0.0.1`. The
dev server is now started with an explicit host. `playwright.config.ts` also passed its flags after a
literal `--`, which Vite ignores; that is fixed too.

### 2.4 Code review of every package

A review of core, feeds, llm, api and web produced 48 findings. All 48 are addressed, and every
code fix has a regression test. The ones that change behaviour:

- **core**: the simulator diverged and threw at ticks above about 7 s (now sub-stepped); the hour of
  day was a linear regression input and produced predictions of ±1 000 bps at midnight UTC (removed
  from the regression, inputs clamped); executions and training samples could be re-priced against a
  frozen quote; the paper trade log grew without bound.
- **feeds**: a simulated fallback quote was not anchored to the live price, so one venue outage
  created four-digit-bps phantom arbitrage in beta; a failing discovery host stalled all Solana
  on-chain venues; Solana RPC calls had no timeout; one reverting Ethereum venue took all four down;
  a failed replay load was never retried; rejected exchange subscriptions were silent.
- **llm**: `claude-fable-5-2` added to the allow-list and one cache-read price corrected; enum
  constraints were missing from the schema sent to the API and one bad rule discarded a whole paid
  run; fallback-served runs were under-metered; the daily budget was reset by every restart (now
  persisted); model text could be echoed into an error response.
- **api**: a WebSocket closed for abuse kept being processed and stopped counting against the
  connection caps; graceful shutdown could skip flushing state; a `.env` at the repository root, as
  the README instructs, was ignored; prod refused the `http://` RPC URLs its own example file
  prescribes (now accepted for private hosts only); `FEEDS=replay` was accepted in prod without an
  override; history files grew without bound (`HISTORY_RETENTION_DAYS`); `/api/health` now answers
  503 when a chain stops ticking.
- **web**: the venue table kept a frozen price for a venue the server had withdrawn; feed statuses
  froze while the socket was down; a ledger reset by another client left ghost trades; a failed
  config request was never retried; a silent socket is now detected and replaced by polling.

Validation numbers before and after (same six seeds): Solana 150–253 → 169–357 trades per run, mean
win rate 53.5 % → 53.9 %; Ethereum mean win rate 9.1 % → 12.5 %, out-of-sample R² −1.25 → +0.18.

## 3. Not tested, and why

- **A real Claude mining call** (`LIVE_LLM=1`): no API key was available to the session. The
  provider is covered against a fake client (requests, refusals, truncation, fallback metering,
  budget, error codes); the request shape was checked against the current API reference, not
  against the live API.
- **An AWS deployment**: the CDK stacks are synthesised and asserted (39 tests), never deployed.
- **`infra/cdk` and the prose docs** did not get the line-by-line review the five code packages
  got. The Dockerfile, compose file, env examples and test counts were checked by running them.
- **Duration**: the live runs lasted minutes, not days. Reconnect and retention logic is covered by
  unit tests on a fake clock, not by a long soak.
- **Real execution**: by design. Nothing is signed or sent (ADR-0002); fill failure on live data is
  still a modelled probability.

Known limits that were left as they are: no authentication on the mutating endpoints (the
deployment guide puts the API behind a private ALB), in-memory paper state, and a simulator that
charges no Jito tip. They are listed in [SECURITY.md](SECURITY.md) §8 and [ARCHITECTURE.md](ARCHITECTURE.md) §11.

## 4. Environment

Node 22.23.5, pnpm 10.28.0, Playwright 1.63.0 with its pinned Chromium, Docker 29.9.3. Live runs went
through an HTTPS proxy with `scripts/dev/ws-env-proxy.mjs`; the image was built from the unmodified
Dockerfile on GitHub's runners and, locally, on a base image that only adds the sandbox's proxy CA.
