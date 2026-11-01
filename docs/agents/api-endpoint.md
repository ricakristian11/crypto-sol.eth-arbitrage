# Playbook: add or change an API endpoint / WS message

1. Types first: add/modify the payload in `packages/core/src/wire.ts` (zod schema + inferred type; `bigint`
   fields travel as decimal strings through `toWire`/`fromWire`). For a new WS message add an `envelope(...)`
   entry to `WsEnvelopeSchema`.
2. Route in `apps/api/src/routes/<area>.ts` (`system`, `market`, `paper`, `patterns`, `models`; register new
   files in `routes/index.ts`); parse body/query/params with `validate(schema.strict(), ...)` and `chainFromQuery`;
   return typed payloads; throw `HttpError(status, code, message)` for failures.
3. If the dashboard needs it live, emit it from `ChainRuntime` / `Orchestrator` (`apps/api/src/runtime/`), add the
   broadcast in `apps/api/src/ws/hub.ts` and handle the new `type` in the reducer of `apps/web/src/state/store.ts`
   (REST calls go in `apps/web/src/state/api.ts`, user actions in `state/actions.ts`).
4. Tests: `apps/api/src/routes/routes.test.ts` using `app.inject()` on `createTestServer()`
   (`src/testing/testServer.ts`); WS messages in `apps/api/src/ws/hub.test.ts` with a real `ws` client against
   `WsEnvelopeSchema`; dashboard fixtures in `apps/web/src/__fixtures__/wire.ts` (parsed through the wire schemas);
   an `e2e/*.spec.ts` case when the UI changed.
5. Document in `docs/ARCHITECTURE.md` §6 and `apps/api/README.md`; if environment-gated, in `docs/ENVIRONMENTS.md`.
