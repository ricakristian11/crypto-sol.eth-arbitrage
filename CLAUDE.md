# CLAUDE.md

Read `AGENTS.md` (conventions, invariants, commands) and `docs/ARCHITECTURE.md` before changing code.
Playbooks for common tasks are in `docs/agents/`. The Claude API usage rules for this repo are in
`docs/LLM_PATTERNS.md` (model allow-list, structured outputs, refusal handling, cost meter).

Quick rules:

- Paper trading only. Never add signing, key handling, or transaction broadcasting.
- `bigint` for token amounts; zod at every boundary; seeded randomness in tests.
- `APP_ENV=prod` must never load `@arb/llm`. Dev/beta may pick any model in the allow-list.
- Run `pnpm typecheck && pnpm lint && pnpm test && pnpm format:check` before declaring work done.
