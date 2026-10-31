# Playbook: add or change an API endpoint / WS message

1. Types first: add/modify the payload in `packages/core/src/wire.ts` (zod schema + inferred type).
2. Route in `apps/api/src/routes/<area>.ts`; validate body/query with the zod schema; return typed payloads.
3. If the dashboard needs it live, add a `Hub` broadcast with a new `type` and handle it in
   `apps/web/src/state/socket.ts`.
4. Tests: `apps/api/src/routes/<area>.test.ts` using `app.inject()`; WS messages via the `ws` client helper.
5. Document in `docs/ARCHITECTURE.md` §6 and, if environment-gated, in `docs/ENVIRONMENTS.md`.
