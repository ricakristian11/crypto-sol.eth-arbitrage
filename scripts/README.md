# @arb/scripts

CLI tools around `@arb/core`. No network in tests; nothing here signs or sends anything.

## `pnpm backtest` → `docs/VALIDATION.md`

Runs `runSimulatedSession` for every chain × seed, replays the regression gate through the
execution-aware and the raw `backtest()` scorer, and renders the validation report.

```bash
pnpm backtest -- --write-docs                       # defaults: both chains, seeds 42,7,123,2024,1,99, 120 min
pnpm backtest -- --chain solana --seed 42 --minutes 120
pnpm backtest -- --out /tmp/report.md --json /tmp/report.json --no-assert
```

Options: `--chain solana|ethereum|both`, `--seeds a,b,c` (`--seed` alias), `--minutes`, `--tick-ms`,
`--notional`, `--out <md>`, `--json <path>`, `--write-docs`, `--no-assert`, `--help`.
Exit codes: 0 ok · 1 Solana mean win rate outside the published [0.50, 0.65] band · 2 usage error.
Runs are deterministic: identical seeds give identical tables. `src/backtest.ts` exports the pipeline
(`parseBacktestArgs`, `runValidation`, `renderReport`, `ValidationResultSchema`, `runCli`) for tests.

## `pnpm --filter @arb/scripts record-fixtures`

Opt-in recorder for raw exchange / DEX payloads (fixtures for the `@arb/feeds` parsers). It needs
outbound access to the hosts in `docs/ARCHITECTURE.md` §3.2 / §4, which are blocked in the sandbox
and in CI, so only the dry run is tested.

```bash
pnpm --filter @arb/scripts record-fixtures -- --target kraken --dry-run        # print URLs / subscriptions
pnpm --filter @arb/scripts record-fixtures -- --target jupiter --out data/fixtures --duration-sec 20
```

Targets: `binance | coinbase | kraken | jupiter | raydium`. Output: `<out>/<target>/<timestamp>.jsonl`,
one `{ ts, target, source, payload }` per raw message. A failed connection exits 2 with a message.
`JUPITER_API_KEY` (presence only is ever printed) and `SOLANA_RPC_URL` are read from the environment.

## Tests

`pnpm --filter @arb/scripts test` (≈ 10 s): `validation.test.ts` runs seeds 42 and 7 for 60 simulated
minutes on both chains into a temp dir and asserts report sections, the Solana band, the JSON schema
and `--write-docs`; `record-fixtures.test.ts` checks argument parsing and the dry-run output only.
