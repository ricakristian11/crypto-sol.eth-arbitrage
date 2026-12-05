# Security

This document is the security baseline for the repository: the threat model, what the current
configuration and design already guarantee, the checklist the not-yet-written packages must satisfy,
and the audit logs. It is updated whenever an audit runs (see §6).

The system is **paper-trading only**. There is no signer, no private key type, no `sendTransaction`
anywhere, and ADR-0002 forbids adding one. Nothing in this repository can move funds. The security
work therefore concentrates on the things that _can_ go wrong in a keyless, read-only market-data
system that calls a paid LLM API and serves a public dashboard.

## 1. Threat model

### 1.1 Assets

| Asset                                                                         | Why it matters                                                                                                               |
| ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY` (dev/beta only)                                           | Leakage = someone else's bill, and the key can be used to exfiltrate prompts. The single most valuable secret in the system. |
| RPC URLs / provider keys (`SOLANA_RPC_URL`, `ETH_RPC_URL`, `JUPITER_API_KEY`) | Paid or rate-limited endpoints; leakage = quota theft; a private node URL leaks network layout.                              |
| AWS credentials and the ECS task role                                         | Only ever held by AWS itself (task role); must carry the minimum permissions.                                                |
| Availability of the dashboard and API                                         | The public surface. A DoS costs money (Fargate, LLM) and credibility.                                                        |
| LLM spend                                                                     | Every `POST /api/patterns/mine` costs real money; the daily budget is a financial control.                                   |
| Integrity of displayed data in prod                                           | Prod must never show simulated data as live, and must never show tampered or spoofed quotes.                                 |
| The build and dependency chain                                                | A compromised dependency runs with the API's network access and secrets.                                                     |
| Paper trade history and pattern store                                         | Low value (reproducible), but tampering would mislead operators.                                                             |

### 1.2 Actors

| Actor                                                | Capability                                         | Motivation                                                                                                                          |
| ---------------------------------------------------- | -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Anonymous internet user                              | Hits the ALB: REST, WebSocket, static files        | DoS, cost abuse (mining endpoint), data scraping, probing for traversal/SSRF                                                        |
| Exchange / DEX API / RPC node (external data source) | Sends arbitrary bytes over WS/REST we connect to   | Usually benign; could be compromised, buggy, or malicious (oversized payloads, hostile JSON, prompt-injection text in symbol names) |
| The LLM (Claude)                                     | Returns structured output we parse                 | Not adversarial, but its output is untrusted by construction (hallucinated features, extreme numbers, oversized rules)              |
| Upstream npm maintainer / registry                   | Publishes code we run at build time and at runtime | Supply-chain compromise                                                                                                             |
| Operator / contributor                               | Has repo write access, runs deploys                | Accidental secret commit, misconfiguration (e.g. `CORS_ORIGIN=*` in prod, `FEEDS=simulated` in prod)                                |
| Insider with AWS access                              | Can read Secrets Manager                           | Out of scope beyond least privilege and audit logging                                                                               |

### 1.3 Trust boundaries

```
 internet ──HTTPS/WSS──▶ ALB ──▶ Fastify (apps/api)  ──▶ packages/core (pure, no I/O)
                                      │
                                      ├──▶ packages/feeds ──WS/REST/RPC──▶ exchanges, DEX APIs, RPC nodes   (untrusted input)
                                      ├──▶ packages/llm   ──HTTPS──▶ Anthropic API                         (dev/beta only; output untrusted)
                                      └──▶ env / Secrets Manager                                          (trusted config, validated by zod)
```

Every arrow that crosses a box is a boundary that must be validated with zod (AGENTS.md convention):
env at boot, HTTP bodies and queries, WebSocket messages in both directions, every raw feed message,
LLM output, and fixtures.

### 1.4 The risks that actually matter here

1. **Secret leakage** (API key in a commit, a log line, an image layer, an error page).
2. **API-cost abuse** (anyone able to trigger LLM mining or bypass the daily budget).
3. **DoS of the public dashboard** (WebSocket flood, oversized bodies, pathological rule expressions, regex, glob).
4. **Supply chain** (unpinned or malicious packages, lifecycle scripts, unverified package manager).
5. **Misleading data in prod** (simulated or stale quotes presented as live; spoofed feed data).

Everything below is organised around these five.

## 2. Vulnerabilities avoided by design

Legend: **guaranteed** = enforced by a file or setting that exists today; **required of
implementation (see checklist)** = the design mandates it and the code is not written yet. The
code-level scan of 2026-11-01 (§8) verified every row against the implementation; rows it could
confirm now cite the file that enforces them.

| Vulnerability class                                          | How it is avoided                                                                                                                                                                                                                                                                                                                                                                                                                       | Where                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Loss of funds, key theft                                     | No signer, no private-key type, no transaction broadcasting; paper engine only. Any PR adding one violates a hard invariant.                                                                                                                                                                                                                                                                                                            | **guaranteed**: `AGENTS.md` invariant 1, ADR-0002, `docs/BLOCKCHAIN_PRINCIPLES.md`; verified by grepping for `sendTransaction`/`signTransaction` (none)                                                                                                                                                                                                                                                                       |
| Secrets committed to git                                     | `.env` and `.env.*` ignored; only `*.example` files with placeholders are tracked; data dirs ignored                                                                                                                                                                                                                                                                                                                                    | **guaranteed**: `.gitignore` lines 6–11; §5 secrets scan                                                                                                                                                                                                                                                                                                                                                                      |
| Secrets baked into Docker image layers                       | Build context excludes `.env*`, `*.pem`, `*.key`, `.git`, `node_modules`, `data/`; runtime stage copies only the pruned API output                                                                                                                                                                                                                                                                                                      | **guaranteed**: `.dockerignore` (root), `infra/docker/Dockerfile` (`COPY --from=build /out/api`)                                                                                                                                                                                                                                                                                                                              |
| Secrets in compose / task definitions                        | `docker-compose.yml` carries only non-secret dev values; `env_file` is commented out; beta/prod inject `ANTHROPIC_API_KEY` from Secrets Manager                                                                                                                                                                                                                                                                                         | **guaranteed**: `infra/docker/docker-compose.yml`; `.env.beta.example` comment; `docs/agents/deploy.md` step 5                                                                                                                                                                                                                                                                                                                |
| Secrets in CloudFormation templates                          | CDK context flag `@aws-cdk/core:checkSecretUsage` makes synth fail on plaintext secret usage                                                                                                                                                                                                                                                                                                                                            | **guaranteed**: `infra/cdk/cdk.json`                                                                                                                                                                                                                                                                                                                                                                                          |
| LLM cost in prod                                             | Prod never loads `@arb/llm`; `LLM_ENABLED` is derived and cannot be forced; `POST /api/patterns/mine`, `GET /api/models` and `PUT /api/models/selected` are 403 in prod before any other work                                                                                                                                                                                                                                           | **guaranteed**: `apps/api/src/config.ts` (`llmEnabled` derived, provider forced `off`, `LLM_ENABLED=true` rejected), `apps/api/src/runtime/orchestrator.ts` (`import('@arb/llm')` is reached only when enabled), `apps/api/src/routes/{patterns,models}.ts`; tests `config.test.ts`, `routes.test.ts`, `orchestrator.test.ts`; `infra/cdk/lib/config.ts` `assertProdInvariants` (no `LLM_*`/`ANTHROPIC*` variable, no secret) |
| LLM cost in dev/beta                                         | `LLM_DAILY_BUDGET_USD` hard stop: projected cost (`max_tokens` + prompt) checked **before** the call, actual `response.usage` recorded after; one request per run, one run in flight; per-IP token bucket on the endpoint; mock provider for CI                                                                                                                                                                                         | **guaranteed**: `packages/llm/src/cost.ts` (`ensureBudget`/`record`), `providers/anthropic.ts` (projection, constant `MAX_OUTPUT_TOKENS`), `miner.ts` (`MinerBusyError`), `apps/api/src/routes/patterns.ts` (`TokenBucket`, 429); tests `cost.test.ts`, `anthropic.test.ts`, `routes.test.ts`                                                                                                                                 |
| LLM executes or hallucinates                                 | Model returns rules in a closed DSL over a closed feature enum; zod-validated twice (structured-output schema, then the core proposal schema), depth ≤ 3, ≤ 8 conditions; ids assigned server-side; backtested before activation; no tool use                                                                                                                                                                                           | **guaranteed**: `packages/llm/src/schema.ts` (`validateProposals`), `packages/core/src/rules/schema.ts` (unrolled `ExprSchema`, `capRule`), `packages/core/src/rules/evaluate.ts` (depth-bounded evaluator), `apps/api/src/runtime/patternRegistry.ts` (`meetsActivationBar`); tests `schema.test.ts` (both packages), `evaluate.test.ts`, `patternRegistry.test.ts`                                                          |
| Prompt injection via market data                             | Digest contains only numbers, booleans and enum values; venue names come from the in-repo registry, never from exchange payloads; the system prompt interpolates in-repo constants only; model output is untrusted and validated                                                                                                                                                                                                        | **guaranteed**: `packages/core/src/digest.ts` (`MarketDigestSchema` has no free-text field), `packages/llm/src/prompt.ts` (`venueLines` from `venuesForChain`), `packages/llm/src/prompt.test.ts`                                                                                                                                                                                                                             |
| `eval` / `Function` / implied eval                           | Banned repository-wide by ESLint; the rule DSL is evaluated by a tree walker                                                                                                                                                                                                                                                                                                                                                            | **guaranteed**: `eslint.config.js` (`no-eval`, `no-implied-eval`, `no-new-func`, plus `@typescript-eslint/no-implied-eval` from `recommendedTypeChecked`)                                                                                                                                                                                                                                                                     |
| Unhandled promise rejections, unsafe `any` flows             | Type-aware lint: `no-floating-promises`, `no-misused-promises`, `recommendedTypeChecked` (`no-unsafe-*`), `switch-exhaustiveness-check`, `no-non-null-assertion`                                                                                                                                                                                                                                                                        | **guaranteed**: `eslint.config.js`                                                                                                                                                                                                                                                                                                                                                                                            |
| Type confusion at boundaries                                 | `strict`, `noUncheckedIndexedAccess`, `useUnknownInCatchVariables`, `verbatimModuleSyntax`, `isolatedModules`                                                                                                                                                                                                                                                                                                                           | **guaranteed**: `tsconfig.base.json`                                                                                                                                                                                                                                                                                                                                                                                          |
| Lifecycle scripts from dependencies (supply chain)           | pnpm 10 does not run dependency `preinstall`/`install`/`postinstall` scripts unless allow-listed; only `esbuild` is allow-listed. Inventory of packages that declare such scripts: `esbuild` (allowed), `tsx` and `vite` declare none (see §4)                                                                                                                                                                                          | **guaranteed**: root `package.json` `pnpm.onlyBuiltDependencies: ["esbuild"]`; `node_modules/.modules.yaml` `pendingBuilds: []`                                                                                                                                                                                                                                                                                               |
| Unpinned dependencies                                        | Every dependency is an exact version; lockfile committed; Docker installs with `--frozen-lockfile`; overrides pin the two patched transitives                                                                                                                                                                                                                                                                                           | **guaranteed**: all `package.json` files, `pnpm-lock.yaml`, `infra/docker/Dockerfile`, root `package.json` `pnpm.overrides`                                                                                                                                                                                                                                                                                                   |
| Wrong package manager / Node version                         | `packageManager: pnpm@10.28.0`, `engines.node >=22.12.0`, `engine-strict=true`; Dockerfile activates the same pnpm via corepack                                                                                                                                                                                                                                                                                                         | **guaranteed**: root `package.json`, `.npmrc`, `infra/docker/Dockerfile`                                                                                                                                                                                                                                                                                                                                                      |
| Insecure registry settings                                   | Registry is `https://registry.npmjs.org/`; no `strict-ssl=false`, no `http:` registry, no `dangerously-allow-all-builds`                                                                                                                                                                                                                                                                                                                | **guaranteed**: `.npmrc`, `pnpm config` (checked 2026-10-31)                                                                                                                                                                                                                                                                                                                                                                  |
| Container runs as root                                       | `USER app` (system user, no shell needed); `NODE_ENV=production`; health check hits `/api/health` only                                                                                                                                                                                                                                                                                                                                  | **guaranteed**: `infra/docker/Dockerfile`                                                                                                                                                                                                                                                                                                                                                                                     |
| Container escalation (`privileged`, extra capabilities)      | ECS task: every Linux capability dropped, read-only root filesystem with task-scoped `/tmp` and `/app/data` volumes, `user: app`, init process, no `privileged`; compose declares no `privileged`, no `cap_add`, no host mounts                                                                                                                                                                                                         | **guaranteed** (ECS): `infra/cdk/lib/arb-stack.ts` (`dropCapabilities(ALL)`, `readonlyRootFilesystem`, `user: 'app'`, `initProcessEnabled`), `infra/cdk/test/synth.test.ts`; compose `cap_drop`/`read_only`/`no-new-privileges` still open (§8 R-2)                                                                                                                                                                           |
| Tests reaching the network                                   | Playwright `baseURL` and both `webServer`s are `127.0.0.1` with `FEEDS=simulated LLM_PROVIDER=mock`; the dashboard test setup stubs `fetch` and `WebSocket` to fail loudly; feed adapters take injected `fetch`/socket factories and the Anthropic provider an injected client, so unit tests never open a connection                                                                                                                   | **guaranteed**: `playwright.config.ts`, `vitest.config.ts`, `apps/web/src/test-setup.ts` (`vi.stubGlobal('fetch'/'WebSocket')`), `packages/feeds/src/testing/{fakeFetch,fakeWebSocket}.ts`, `packages/llm/src/__fixtures__/anthropic.ts`                                                                                                                                                                                      |
| Dev proxy to untrusted hosts                                 | Vite dev proxy targets `127.0.0.1:<API_PORT>` only                                                                                                                                                                                                                                                                                                                                                                                      | **guaranteed**: `apps/web/vite.config.ts`                                                                                                                                                                                                                                                                                                                                                                                     |
| Path traversal in static serving                             | `@fastify/static` with `root` pinned to the resolved `WEB_DIST`, `wildcard: false`, dotfiles ignored, SPA fallback serves only `index.html`; `..` and `%2e%2e` return 404                                                                                                                                                                                                                                                               | **guaranteed**: `apps/api/src/routes/static.ts`, `apps/api/src/routes/static.test.ts`                                                                                                                                                                                                                                                                                                                                         |
| SSRF                                                         | Outbound URLs come only from constants in `packages/feeds` and from zod-validated env; every REST call passes `assertAllowedUrl` (per-call host allow-list, `https:` only, no userinfo, `redirect: 'error'`); RPC clients are built from the validated URL with the same check; no endpoint accepts a URL                                                                                                                               | **guaranteed**: `packages/feeds/src/util/fetchJson.ts`, `registry.ts` `checkUrl`, `dex/solana/rpc.ts`, `dex/ethereum/client.ts`, `cex/common.ts` (`wss:` + exchange host list); `apps/api/src/routes/*.ts` strict bodies; tests `fetchJson.test.ts`, `registry.test.ts`                                                                                                                                                       |
| WebSocket DoS                                                | 64 KiB max payload, no compression, global and per-IP connection caps, 10 msg/s per connection, heartbeat timeout, hello timeout, close on invalid JSON, slow consumers dropped at 1 MiB buffered                                                                                                                                                                                                                                       | **guaranteed**: `apps/api/src/ws/hub.ts`, `apps/api/src/ws/hub.test.ts`; `TRUST_PROXY` set to the VPC CIDR by `infra/cdk/lib/arb-stack.ts` so the per-IP cap sees the client (§8 S-2)                                                                                                                                                                                                                                         |
| HTTP DoS / injection                                         | 16 KiB body limit, JSON only (415 otherwise), zod `.strict()` on every body/query/param, CORS from config, security headers on every response, `{ error: { code, message } }` without stack traces                                                                                                                                                                                                                                      | **guaranteed**: `apps/api/src/server.ts`, `apps/api/src/routes/validate.ts`, `apps/api/src/routes/routes.test.ts`                                                                                                                                                                                                                                                                                                             |
| Rule-DSL DoS                                                 | Expression schema unrolled to a fixed depth (a 100 000-level `not` chain is rejected structurally, no recursion); `capRule` counts depth and conditions; the evaluator is depth-bounded and throws `RuleTooDeepError` even on an unvalidated rule                                                                                                                                                                                       | **guaranteed**: `packages/core/src/rules/schema.ts`, `packages/core/src/rules/evaluate.ts` (§8 S-3), tests `schema.test.ts`, `evaluate.test.ts`                                                                                                                                                                                                                                                                               |
| Prototype pollution                                          | `safeJsonParse` rejects `__proto__`/`constructor`/`prototype` object keys for every JSON parsed outside Fastify (WS frames, REST bodies from venues, JSONL, pattern store); zod `.strict()` schemas; `Map` for stores keyed by external strings; no `Object.assign`/deep-merge of untrusted objects                                                                                                                                     | **guaranteed**: `packages/feeds/src/util/json.ts`, `json.test.ts`; `apps/api/src/runtime/{patternRegistry,tokenBucket}.ts`, `apps/api/src/ws/hub.ts`                                                                                                                                                                                                                                                                          |
| ReDoS                                                        | No `new RegExp(` anywhere in runtime code; the only regexes are literals with linear patterns over length-capped strings (`^-?\d+$`, `^\d+$`, model id, `TRUST_PROXY` entries, pattern id, `sk-ant-` redaction); feed parsers use zod                                                                                                                                                                                                   | **guaranteed**: grep in §8 (`new RegExp(`: none in `packages/*`, `apps/*`, `scripts`)                                                                                                                                                                                                                                                                                                                                         |
| Log hygiene                                                  | pino redaction of `authorization`, `cookie`, `*apiKey*`, `*_KEY`, `*secret*`, `*token*`; boot log prints only enum values and key _presence_; request log is method/url/status only; error text from providers passes `errorMessage()`, which reduces every URL to scheme + host (RPC provider keys live in the path) and caps the length; Anthropic SDK errors are mapped to status/type/request id and `sk-ant-` strings are redacted | **guaranteed**: `apps/api/src/logger.ts`, `apps/api/src/config.ts` `bootSummary`, `packages/feeds/src/errors.ts` (§8 S-1), `packages/llm/src/providers/anthropic.ts` `redactSecrets`/`mapSdkError`; tests `logger.test.ts`, `main.test.ts`, `errors.test.ts`, `anthropic.test.ts`                                                                                                                                             |
| Misleading data in prod                                      | `FEEDS_FALLBACK=none` in prod; `FEEDS=simulated` rejected in prod unless `ALLOW_SIMULATED_IN_PROD=true`; the feed manager throws on either in prod and drops any simulated quote that still arrives; every quote and status carries `source`; a down feed is reported as down; the CDK prod config cannot carry a fallback                                                                                                              | **guaranteed**: `apps/api/src/config.ts` `crossChecks`, `packages/feeds/src/manager.ts`, `packages/feeds/src/registry.ts`, `infra/cdk/lib/config.ts` `assertProdInvariants`; tests `config.test.ts`, `manager.test.ts`, `synth.test.ts`                                                                                                                                                                                       |
| Cloud blast radius                                           | Task role has **no** IAM statements (the app calls no AWS API); the execution role pulls the image, writes its log group and reads only the referenced secrets (plus `kms:Decrypt` on the CMK when given); app SG egress is 443 plus the node RPC ports inside the VPC; node SGs admit only the app SG; no public RPC ports; ALB only exposes 80/443                                                                                    | **guaranteed**: `infra/cdk/lib/arb-stack.ts`, `infra/cdk/test/synth.test.ts` ("task role has no IAM statements", "security groups expose no RPC ports")                                                                                                                                                                                                                                                                       |
| RPC provider key disclosure through error text               | viem puts the full request URL (provider keys live in its path) and the request body into every transport error; such text reaches `FeedStatus.message` (anonymous `GET /api/health`, the `feed_status` WebSocket event, the dashboard) and the logs. `errorMessage()` now reduces every URL to scheme + host, collapses to one line and caps at 400 characters; URL-validation errors withhold the raw value                           | **guaranteed**: `packages/feeds/src/errors.ts` (`redactUrls`, `errorMessage`), `util/fetchJson.ts`, `dex/solana/rpc.ts`; tests `errors.test.ts`, `dex/ethereum/ethereum.test.ts` (§8 S-1)                                                                                                                                                                                                                                     |
| Rate limits keyed on the load balancer instead of the client | The ECS task definition sets `TRUST_PROXY` to the VPC CIDR, so `request.ip` behind the ALB is the client address for the per-IP WebSocket cap and the mining token bucket; `TRUST_PROXY=true` is rejected by the env schema                                                                                                                                                                                                             | **guaranteed**: `infra/cdk/lib/arb-stack.ts`, `infra/cdk/test/synth.test.ts`, `apps/api/src/config.ts` (§8 S-2)                                                                                                                                                                                                                                                                                                               |
| Unbounded integer strings on the wire                        | `bigintString` is capped at 80 characters (2^256 has 78 digits) before any `BigInt()` conversion in the `fromWire` helpers, the JSONL replay reader and the pattern store                                                                                                                                                                                                                                                               | **guaranteed**: `packages/core/src/wire.ts`, `wire.test.ts` (§8 S-4)                                                                                                                                                                                                                                                                                                                                                          |

## 3. Implementation checklist

The later full-code scan verifies each item against `packages/feeds`, `packages/llm`, `apps/api`,
`apps/web` and `infra/cdk`. Tick an item only with a file reference next to it.

### 3.1 SSRF and outbound connections

- [ ] RPC and exchange URLs are read only from env (`SOLANA_RPC_URL`, `ETH_RPC_URL`, optional `*_WS_URL`) and validated at boot with zod: `https:`/`wss:` required outside dev (plain `http:` only towards a private host: RFC 1918, loopback, `*.internal`), host must match an allow-list or be a private address only in prod. Comma-separated lists are split and validated per entry. (partial, re-verified 2026-11-01: scheme (`https:` outside dev) and userinfo checks in packages/feeds/src/registry.ts `checkUrl`, packages/feeds/src/dex/solana/rpc.ts and dex/ethereum/client.ts (`assertAllowedUrl` against the URL's own host); `ETH_RPC_URL` is split and checked per entry (≤ 10); no host allow-list / private-address check in prod yet, see §8 R-4)
- [x] No REST or WS endpoint accepts a URL, hostname, venue endpoint or "custom RPC" from a client. Venue → URL mapping lives in `packages/feeds/src/registry.ts` and is not writable at runtime. (apps/api/src/routes/*.ts: strict zod bodies/queries only; packages/feeds/src/registry.ts)
- [x] `JUPITER_API_KEY` and friends are sent only to the documented host (`api.jup.ag`), never to a host derived from data. (packages/feeds/src/dex/solana/jupiter.ts `get()`: the header is attached only when the host is `api.jup.ag`)
- [x] Every outbound call uses `withRetry` + `RateLimiter` (`packages/feeds/src/util/*`) and a timeout; a test covers each adapter without network. (packages/feeds/src/util/{retry,rateLimiter,fetchJson,reconnectingWebSocket}.ts used by cex/*.ts, dex/solana/{jupiter,discovery,onchain}.ts, dex/ethereum/{adapter,client}.ts; each adapter has a *.test.ts with fake fetch/sockets)

### 3.2 WebSocket server (`/ws`)

- [x] `@fastify/websocket` configured with `maxPayload` ≤ 64 KiB and `perMessageDeflate: false`. (apps/api/src/ws/hub.ts `registerHub`: 64 KiB, `perMessageDeflate: false`)
- [x] A global connection cap (default 100) and a per-IP cap (default 5) measured from `request.ip` with `trustProxy` set only to the ALB range. (apps/api/src/ws/hub.ts `handleConnection`, `WS_MAX_CONNECTIONS*` in apps/api/src/config.ts, `TRUST_PROXY` CIDR list; the ECS task definition sets `TRUST_PROXY` to the VPC CIDR, infra/cdk/lib/arb-stack.ts, §8 S-2)
- [x] Per-connection inbound rate limit (e.g. 10 messages/s); excess → close `1008`. (apps/api/src/ws/hub.ts `takeToken` (10/s, burst 20) → 1008)
- [x] A close for cause or a cap refusal does not depend on the peer answering: the socket is inert at once (no further message handling, counting or log lines), keeps its slot in the global and per-IP caps until its `close` event, and is `terminate()`d after `WS_CLOSE_GRACE_MS` (1 s). (apps/api/src/ws/hub.ts `abuse`, `expire`; apps/api/src/ws/hub.test.ts raw-socket peers that ignore the close frame)
- [x] Heartbeat: server pings every 30 s, terminates sockets that miss two pongs; idle timeout for sockets that never send `hello`. (apps/api/src/ws/hub.ts `beat`, `WS_HELLO_TIMEOUT_MS`)
- [x] Every inbound message is `JSON.parse`d inside try/catch and validated with the zod `ClientMessage` schema; invalid → close `1003` (unsupported data), never throw. (apps/api/src/ws/hub.ts `onMessage`: `safeJsonParse` + `ClientMessageSchema.strict()` → 1003)
- [x] Broadcast payloads are built once per tick (`JSON.stringify` once), not per client. (apps/api/src/ws/hub.ts `broadcast`)
- [x] Outbound queue per client is bounded (`socket.bufferedAmount` check; drop slow consumers). (apps/api/src/ws/hub.ts `send`: `bufferedAmount` > 1 MiB terminates)

### 3.3 WebSocket clients (CEX adapters in `packages/feeds`)

- [x] `ws` client created with `maxPayload` (1 MiB) and `handshakeTimeout`. (packages/feeds/src/util/reconnectingWebSocket.ts `connect`)
- [x] Every frame parsed through a zod schema; unexpected shape → counted and ignored, never thrown into the event loop. (packages/feeds/src/cex/{binance,coinbase,kraken}.ts schemas, cex/common.ts `handleMessage` counts `parseErrors`)
- [x] Heartbeat watchdog and full-jitter backoff as described in `docs/ARCHITECTURE.md` §4; reconnect storms capped. (packages/feeds/src/util/reconnectingWebSocket.ts, util/retry.ts `fullJitterDelayMs` capped at `backoffCapMs`)
- [x] Prices arrive as strings or numbers from the exchange; converted with explicit `Number()`/`parseUnits` and range-checked (finite, > 0) before use. (packages/feeds/src/util/numbers.ts `toPositiveNumber`, used by every CEX parser; core `quoteFromCexTick` rejects invalid levels)

### 3.4 HTTP (Fastify)

- [x] `@fastify/cors` origin comes from `CORS_ORIGIN` only; `*` is rejected by the env schema when `APP_ENV !== 'dev'`. (apps/api/src/config.ts `crossChecks`, apps/api/src/server.ts)
- [x] Security headers on every response: `Content-Security-Policy` (self + `connect-src` for the API/WS origin), `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `Permissions-Policy` minimal, `Strict-Transport-Security` behind the ALB. (A small `onSend` hook or `@fastify/helmet`; if a plugin is added, pin it exactly.) (apps/api/src/server.ts `SECURITY_HEADERS` onSend hook, HSTS outside dev)
- [x] `bodyLimit` ≤ 16 KiB on the Fastify instance (no endpoint needs more). (apps/api/src/server.ts `BODY_LIMIT_BYTES`)
- [x] Every body and query is validated with zod (`safeParse`, `.strict()`), 400 on failure with the zod issue list only. (apps/api/src/routes/validate.ts, `.strict()` schemas in every route module)
- [x] Unknown routes return JSON 404; wrong methods return 405 with `Allow`; the global error handler logs the full error server-side and returns `{ error: { code, message } }` without stack traces or internal paths (`NODE_ENV=production` already suppresses Fastify's default stack, but set the handler explicitly). (apps/api/src/server.ts `setNotFoundHandler`/`setErrorHandler`)
- [x] `trustProxy` is set to the ALB/VPC CIDR, not `true`. (apps/api/src/config.ts `TRUST_PROXY` (CIDR list or false))
- [x] `PUT /api/paper/settings` bounds: `notionalUsd` ∈ [1, 1e6], `minNetBps` ∈ [0, 1e3] (the wire schema caps it at 1 000; the dashboard form enforces the same range); `GET /api/paper/trades?limit=` capped (≤ 1000). (apps/api/src/routes/paper.ts `SettingsBodySchema`, `MAX_TRADES_LIMIT`)
- [x] Request logging excludes headers (`authorization`, cookies) and bodies. (apps/api/src/logger.ts `req` serializer, server.ts onResponse hook)

### 3.5 Rule DSL and LLM output

- [x] The zod schema for `PatternRule` enforces depth ≤ 3 and ≤ 8 conditions **inside the schema** (`superRefine` counting nodes) so an oversized rule is rejected before `evaluateRule` ever runs. (packages/core/src/rules/schema.ts `capRule` superRefine, unrolled `ExprSchema`)
- [x] `evaluateRule` is depth-bounded (explicit depth parameter, throws `RuleTooDeep`) even though the schema already caps it; defence in depth. (packages/core/src/rules/evaluate.ts `evaluateExpr(expr, features, depth)` throws `RuleTooDeepError` (packages/core/src/errors.ts) at any compound node that would recurse below `RULE_LIMITS.maxDepth`; `evaluateRule` propagates it; packages/core/src/rules/evaluate.test.ts, §8 S-3)
- [x] Numeric fields have bounds (`value` finite, `minNetBps`, `maxNotionalUsd`, `expectedEdgeBps`, `confidence ∈ [0,1]`); strings (`id`, `name`, `hypothesis`) have max lengths (64 / 80 / 500). (packages/core/src/rules/schema.ts `ruleBody` (hypothesis ≤ 400))
- [x] `FeatureName` is a `z.enum` built from the closed list; the LLM cannot reference anything else. (packages/core/src/rules/schema.ts, packages/llm/src/schema.ts `LlmCondSchema`)
- [x] Rule ids are generated server-side (not taken from model output) so they cannot collide with or overwrite existing rules. (packages/llm/src/schema.ts: `LlmPatternSchema` has no id, `normalizeRule` assigns it)
- [x] `stop_reason === 'refusal'` and `'max_tokens'` paths tested; a non-JSON or schema-invalid response yields zero rules and a logged event, never an exception to the client. (packages/llm/src/providers/anthropic.ts + anthropic.test.ts; the API answers 502 `invalid_model_output` / 200 with `refused` and no stack, apps/api/src/runtime/orchestrator.ts `mapLlmError`)

### 3.6 Prompt injection via market data

- [x] `buildDigest()` emits only numbers, booleans and values from closed enums (`Chain`, `VenueId`, `FeatureName`). No free-text field from any external payload (exchange symbol names, pool labels, error messages) reaches the prompt. (packages/core/src/digest.ts + `MarketDigestSchema`; packages/llm/src/prompt.test.ts asserts registry enums only)
- [x] Venue labels in the digest come from `packages/core/src/venues.ts`, not from feed messages. (packages/llm/src/prompt.ts `venueLines` uses core `venuesForChain`)
- [x] Model output is never echoed into a later prompt, a log at `info` or above, or the UI without passing the schema; `hypothesis` is rendered as text (React escapes it), never as HTML or Markdown-with-HTML. (packages/llm/src/miner.ts and providers/anthropic.ts log counts/categories only; the `InvalidOutputError` detail that reaches the 502 body and the logs is built by `describeIssues` from schema paths and a fixed vocabulary, never from the JSON parser's or zod's message, which quote the input; apps/web renders `hypothesis` as text (no innerHTML))
- [x] The system prompt is a constant in `packages/llm/src/prompt.ts` with no interpolation. (`buildSystemPrompt` interpolates in-repo constants only; prompt.test.ts asserts it is stable and id/timestamp-free)

### 3.7 Cost abuse

- [x] `LLM_DAILY_BUDGET_USD` enforced server-side in `packages/llm/src/cost.ts` before each request (projected cost from `max_tokens` + cached input) and after (actual usage, summed over `usage.iterations` for a fallback-served run; the projection itself when a run is abandoned at its deadline or breaks mid-stream). Over budget → 429 from `POST /api/patterns/mine`. (packages/llm/src/cost.ts `ensureBudget`/`recordUsd`, providers/anthropic.ts projection and `billedUsage`; apps/api/src/runtime/orchestrator.ts maps `BudgetExceededError` → 429)
- [x] `POST /api/patterns/mine` rate-limited (e.g. 1 request / 60 s globally, 1 in flight) and returns 403 in prod before any other work. (apps/api/src/routes/patterns.ts: 403 first, per-IP token bucket (burst 2, 1/30 s) → 429, `MinerBusyError` → 409)
- [x] `LLM_MINE_INTERVAL_MIN` periodic mining respects the same budget and is off by default. (apps/api/src/runtime/orchestrator.ts `minePeriodic` goes through the same miner/cost meter; default 0)
- [x] `PUT /api/models/selected` accepts only ids from the allow-list in `packages/llm/src/models.ts`. (apps/api/src/runtime/orchestrator.ts `selectModel` → `isAllowedModel`)
- [x] `max_tokens` is a constant sized for K rules, not derived from a request. (packages/llm/src/providers/anthropic.ts `MAX_OUTPUT_TOKENS`)

### 3.8 Prototype pollution, ReDoS, parsing

- [x] No `Object.assign`/spread/deep-merge of untrusted objects into config or state; parse with `JSON.parse` then zod `.strict()`; use `Object.create(null)` or `Map` for keyed stores indexed by external strings (venue ids are internal, but pattern ids and query keys are not). (no `Object.assign` in feeds/llm/api; `Map` stores in apps/api/src/runtime/{patternRegistry,tokenBucket}.ts and ws/hub.ts)
- [x] No `new RegExp(` with any non-literal argument anywhere (lint rule `require-unicode-regexp` optional; grep enforced by the scan). (grep over packages/feeds, packages/llm, apps/api: none)
- [x] Feed payloads are parsed by zod schemas, not by regex; symbol matching uses `===` against registry constants. (packages/feeds/src/cex/*.ts, dex/solana/{jupiter,discovery}.ts schemas; symbols matched against constants)
- [x] `secure-json-parse` (already a Fastify dependency) or an explicit `__proto__` check is used for any JSON that is parsed outside Fastify's body parser (WS messages, replay files, pattern store). (packages/feeds/src/util/json.ts `safeJsonParse`, used by ws/hub.ts, runtime/patternRegistry.ts, replay/jsonl.ts, util/fetchJson.ts)

### 3.9 Log hygiene

- [x] pino `redact` configured with at least `['req.headers.authorization', 'req.headers.cookie', '*.apiKey', '*.api_key', '*.ANTHROPIC_API_KEY', '*.JUPITER_API_KEY', '*.password', '*.secret', '*.token']` and `censor: '[redacted]'`. (apps/api/src/logger.ts `REDACT_PATHS`, `REDACT_CENSOR`)
- [x] The parsed env object is never logged; boot logs print only `APP_ENV`, `FEEDS`, `GATE_MODE`, `LLM_PROVIDER`, `LLM_MODEL` and whether a key is _present_ (boolean). (apps/api/src/config.ts `bootSummary` (booleans for key presence), apps/api/src/main.ts)
- [x] RPC URLs are logged with userinfo and query string stripped (provider keys often live there). (The API never logs an RPC URL itself and userinfo is rejected at boot (apps/api/src/config.ts, packages/feeds/src/registry.ts `checkUrl`); viem, however, embeds the full request URL in every transport error, so packages/feeds/src/errors.ts `errorMessage` strips every URL to scheme + host before error text reaches a log line or a feed status (§8 S-1); only exchange `wss:` URLs appear in packages/feeds/src/util/reconnectingWebSocket.ts logs)
- [x] Error objects from the Anthropic SDK are logged by `status`, `error.type` and request id, not by dumping the request. (packages/llm/src/providers/anthropic.ts `mapSdkError`, logged with kind/status/type/requestId)

### 3.10 Static files

- [x] `@fastify/static` registered with `root: WEB_DIST` (absolute, resolved once at boot), `prefix: '/'`, `wildcard: false` or an explicit SPA fallback that serves `index.html` only for `GET` paths without a file extension, `serveDotFiles: false`, `index: ['index.html']`. (apps/api/src/routes/static.ts `registerStatic`, `isSpaPath`)
- [x] No route builds a filesystem path from request input other than through `@fastify/static`. (apps/api/src/routes/static.ts `sendIndex` serves only `index.html`)
- [x] `HISTORY_DIR` and `REPLAY_FILE` come from env only, are resolved with `path.resolve` and must stay inside the configured data root. (apps/api/src/config.ts `crossChecks` `insideRoot`, packages/feeds HistoryRecorder/ReplayAdapter `root`)

### 3.11 Supply chain

- [ ] CI (when added under `.github/workflows`) runs `pnpm install --frozen-lockfile`, `pnpm audit --prod --audit-level=moderate`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and the secrets sweep from §6.
- [ ] Any new dependency is pinned exactly, has a maintained release line, and is justified in the PR; prefer the Node standard library (`fetch`, `WebSocket` via `ws` only where protocol-level control is needed).
- [ ] Consider `minimumReleaseAge` (pnpm-workspace.yaml) of ≥ 3 days to avoid installing a package minutes after publication.
- [ ] Consider pinning `packageManager` with its integrity hash (`corepack use pnpm@10.28.0` writes `pnpm@10.28.0+sha512.…`).
- [ ] Consider pinning the Docker base image by digest (`node:22-bookworm-slim@sha256:…`) and refreshing it on a schedule.

### 3.12 CDK / IAM least privilege

- [x] Task execution role: pull image + write to its own log group + `secretsmanager:GetSecretValue` on the specific secret ARNs (and `kms:Decrypt` on the CMK). Nothing else. (infra/cdk/lib/arb-stack.ts: CDK-managed execution role, `ecs.Secret.fromSecretsManager` grants read on the named secrets only, `kms:Decrypt` only with `-c secretsKmsKeyArn`; infra/cdk/test/synth.test.ts asserts no `secretsmanager:*` and no `GetSecretValue` on `*`)
- [x] Task role: **no** AWS permissions (the app calls no AWS API at runtime). If EMF metrics are emitted via stdout, no permission is needed. (infra/cdk/lib/arb-stack.ts never grants the task role; synth.test.ts "task role has no IAM statements")
- [x] Security groups: ALB SG accepts 443 from the internet (optionally restricted); app SG accepts 8787 only from the ALB SG; node SGs (Solana 8899/8900, Ethereum 8545/8546) accept only from the app SG; no public RPC ports; egress from the app SG restricted to 443 plus the node ports inside the VPC. (infra/cdk/lib/arb-stack.ts `appSecurityGroup` with `allowAllOutbound: false`, egress 443 + 8899 + 8545 to the node SG or the VPC CIDR; node SG ingress from the app SG only when `-c nodeSecurityGroupId` is given; synth.test.ts "security groups expose no RPC ports", "nodeSecurityGroupId opens the node SG to the app SG on 8899 and 8545 only")
- [x] Fargate task: `readonlyRootFilesystem: true` with an ephemeral `/tmp` and (if `HISTORY_DIR` is used) a dedicated volume; `linuxParameters.initProcessEnabled`; no `privileged`; `user: 'app'`. (infra/cdk/lib/arb-stack.ts: `readonlyRootFilesystem: true`, task-scoped `tmp` and `data` volumes, `initProcessEnabled: true`, `dropCapabilities(ALL)`, `user: 'app'`; synth.test.ts "ARM64 Linux Fargate task, read-only root, non-root user")
- [x] Secrets are referenced via `ecs.Secret.fromSecretsManager`, never `environment`; `cdk synth` output contains no secret value (`@aws-cdk/core:checkSecretUsage` is already on). (infra/cdk/lib/arb-stack.ts `secrets.ANTHROPIC_API_KEY`, optional `SOLANA_RPC_URL`/`ETH_RPC_URL` from `-c rpcSecretArn`; synth.test.ts "ANTHROPIC_API_KEY from Secrets Manager", "rpcSecretArn moves the RPC URLs into Secrets Manager references")
- [x] Prod task definition has no `ANTHROPIC_API_KEY` or `LLM_*` entries at all; `synth.test.ts` asserts this. (infra/cdk/lib/config.ts `assertProdInvariants` + `isLlmVariable`; synth.test.ts "prod: has no LLM variables, no LLM secret")
- [ ] CloudWatch alarms: feed down > 5 min, 5xx rate, and `llm_*` metrics present in prod (must be absent). (partial: `feed_down` metric-filter alarm (beta/prod), ALB 5xx-rate and unhealthy-host alarms exist in infra/cdk/lib/arb-stack.ts; the API emits no `llm_*` metric at all, so there is nothing to alarm on, see §8 R-7)

### 3.13 Container hardening

- [ ] compose and ECS: `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `read_only: true` + `tmpfs: /tmp`, memory and PID limits. (partial: ECS drops all capabilities, read-only root with task-scoped `/tmp`, task memory limit (infra/cdk/lib/arb-stack.ts; Fargate has no tmpfs or PID limit); `infra/docker/docker-compose.yml` is not hardened yet, §8 R-2)
- [ ] compose publishes the port on loopback for local runs (`127.0.0.1:8787:8787`) because dev uses `CORS_ORIGIN=*`. (not done: compose publishes `8787:8787` on every interface, §8 R-2)
- [x] Node runtime flags: evaluate `--disallow-code-generation-from-strings`. It blocks `eval`/`new Function` at runtime, but Fastify's `ajv` and `fast-json-stringify` compile route schemas with `new Function`; it is only safe if the API passes no `schema` objects to Fastify (zod-only validation, `serializerOpts` untouched). Decide, document, and test the chosen configuration in the API's boot test. (decided against: find-my-way compiles param objects with `new Function`; documented in apps/api/README.md and apps/api/src/main.test.ts boot test)
- [x] `node --max-old-space-size` sized to the task memory so a leak crashes fast instead of swapping. (infra/cdk/lib/config.ts `nodeHeap`: `NODE_OPTIONS=--max-old-space-size=<75 % of task memory>` per environment)

### 3.14 Tests that prove the above (no network)

- [x] WS: oversized frame → close; invalid JSON → close; > per-IP cap → refused; heartbeat miss → terminate. (apps/api/src/ws/hub.test.ts)
- [x] HTTP: body > limit → 413; unknown field in body → 400; `..` path → 404; 404/405 shapes; error handler hides stack. (apps/api/src/routes/routes.test.ts, apps/api/src/routes/static.test.ts)
- [x] Rules: depth 4 and 9 conditions rejected by the schema; evaluator refuses depth > cap even if called directly. (packages/core/src/rules/schema.test.ts and packages/llm/src/schema.test.ts for the schema; packages/core/src/rules/evaluate.test.ts "refuses a deeper expression with RuleTooDeepError even when called directly" and the 100 000-level chain test)
- [x] LLM: refusal, `max_tokens`, invalid JSON, over-budget, prod-disabled, injected text in a venue label never reaches the prompt. (packages/llm/src/providers/anthropic.test.ts, prompt.test.ts, apps/api/src/runtime/orchestrator.test.ts)
- [x] Config: `CORS_ORIGIN=*` with `APP_ENV=prod` fails boot; `LLM_ENABLED=true` in prod fails boot; `FEEDS=simulated` in prod fails boot without the explicit override. (apps/api/src/config.test.ts)
- [x] Logs: a boot with a key set never prints the key (snapshot the redacted output). (apps/api/src/main.test.ts, apps/api/src/logger.test.ts)

## 4. Dependency audit log

### 2026-10-31 — initial audit (scaffold + `packages/core` in progress)

Environment: Node v22.23.4, pnpm 10.28.0, registry `https://registry.npmjs.org/`.

Commands:

```
pnpm audit
pnpm audit --json
pnpm audit --prod --json
pnpm -r outdated
pnpm licenses list
```

Results before patching: 2 advisories, both **moderate**, both transitive, none in code paths that accept
untrusted input in this repository.

| #   | Package     | Installed | Vulnerable         | Fixed in   | Advisory                                                                                                          | Path(s)                                                                      | Disposition                                                              |
| --- | ----------- | --------- | ------------------ | ---------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| 1   | `minimatch` | 10.2.6    | `<11.0.1`          | `>=11.0.1` | GHSA-g3hv-75wg-m249 / CVE-2026-118764, "potential denial of service via globparts amplification"                  | `.>eslint>minimatch` (dev); `apps/api>@fastify/static>glob>minimatch` (prod) | **Patched** via `pnpm.overrides` `"minimatch@>=9.0.0 <11.0.1": "11.0.3"` |
| 2   | `glob`      | 13.0.6    | `>=9.0.0 <=14.0.1` | `>=14.0.2` | GHSA-3g3m-2fjr-6pw4 / CVE-2026-118773, "AbortSignal cancellation bypass allows post-timeout filesystem traversal" | `apps/api>@fastify/static>glob` (prod)                                       | **Patched** via `pnpm.overrides` `"glob@>=9.0.0 <14.0.2": "14.0.3"`      |

Why overrides rather than direct bumps: `eslint@10.14.0` (latest) still declares `minimatch@^10.2.6` and
`@fastify/static@10.1.8` (latest) still declares `glob@^13.0.0`, so no direct-dependency bump fixes
either. The fixes exist only in the next major of each transitive, which is why a cross-major override
was necessary.

Compatibility evidence gathered before overriding:

- `@fastify/static` uses `glob('**/**', { cwd, absolute, follow, nodir, dot, ignore })` only when
  `wildcard: false`; all of those options exist unchanged in glob 14. A smoke test
  (`Fastify` + `@fastify/static` + `wildcard: false` + `app.inject`) served files correctly and returned
  404 for `/../package.json` and `/%2e%2e/%2e%2e/package.json` with glob 14.0.3.
- `eslint` uses `new Minimatch(pattern, { dot: true }).match(path[, partial])`; the `require` entry point
  and the `dot` option exist in minimatch 11. ESLint runs end-to-end with minimatch 11.0.3 (ignore
  patterns resolve correctly; `pnpm exec eslint . --ignore-pattern 'packages/core/**'` exits 0 while
  `packages/core` is still being written).
- Engines for all four replacement packages (`glob@14.0.3`, `minimatch@11.0.3`, `path-scurry@3.0.0`,
  `@isaacs/nonrecursive-glob-match@1.0.3`) are `18 || 20 || >=22`.
- Patched versions were published 2026-10-27/28 (3–4 days before this audit). The latest patch of each
  major was chosen (11.0.3 contains a matcher cache and lazy-parse fixes over 11.0.1; 14.0.3 is a
  4-line change over 14.0.2) because the earlier patches were superseded within hours.

Exploitability in this repository (before the patch): **not exploitable**. The only runtime consumer
is `@fastify/static`, which passes a constant pattern (`'**/**'`) and no `AbortSignal`; the minimatch
pattern is therefore never attacker-controlled. The dev consumer (eslint) matches developer-authored
config globs. The patch was applied anyway because the cost is nil and the override prevents
reintroduction through a future dependency.

Results after `pnpm install` and re-audit (`pnpm audit`, `pnpm audit --json`, `pnpm audit --prod --json`):
**0 vulnerabilities** (prod: 209 dependencies, all: 505). Lockfile delta: `glob 13.0.6 → 14.0.3`,
`minimatch 10.2.6 → 11.0.3`, `path-scurry 2.0.2 → 3.0.0`, `+ @isaacs/nonrecursive-glob-match 1.0.3`.

`pnpm -r outdated` (nothing security-relevant; all exact pins, no advisories on the current versions):

| Package                  | Current | Latest | Note                                                                      |
| ------------------------ | ------- | ------ | ------------------------------------------------------------------------- |
| `@playwright/test` (dev) | 1.63.0  | 1.64.1 | minor; bump at leisure                                                    |
| `@types/node` (dev)      | 22.20.5 | 26.6.6 | types only; deliberately kept on the 22 line to match the Node 22 runtime |
| `typescript` (dev)       | 6.0.3   | 7.0.2  | major; not a security item                                                |

`pnpm licenses list`: 411 packages; MIT 330, Apache-2.0 27, ISC 25, BSD-2/3 16, BlueOak-1.0.0 5
(glob/minimatch family), MPL-2.0 3 (`lightningcss`, a dev-only Tailwind dependency, file-level
copyleft, acceptable), MIT-0 2, CC0-1.0 1, Unlicense 1 (`fast-sha256`), one combined
`MIT AND ISC AND BSD-3-Clause` (`victory-vendor`). No GPL/AGPL/SSPL/unknown licenses.

Lifecycle scripts: with pnpm 10 no dependency install script runs unless listed in
`pnpm.onlyBuiltDependencies`. The only installed package that declares one is `esbuild@0.28.2`
(`postinstall: node install.js`), and it is the only allow-listed entry. `node_modules/.modules.yaml`
records `pendingBuilds: []`.

Deferred items: none.

### 2026-11-01 — re-audit during the code-level scan (§8)

Environment: Node v22.23.4, pnpm 10.28.0, registry `https://registry.npmjs.org/`. Commands:
`pnpm audit --json`, `pnpm audit --prod --json`.

Result: **0 vulnerabilities** at every level (info/low/moderate/high/critical) in both runs; 505
dependencies in total, 209 runtime dependencies. The two overrides from 2026-10-31 (`glob@14.0.3`,
`minimatch@11.0.3`) are still the installed versions. No dependency was added, removed or changed
by the scan.

## 5. Secrets scan log

### 2026-10-31

Scope: whole tree excluding `node_modules`, `.git`, `dist`, `coverage`, `pnpm-lock.yaml`.

Command (see §6 for the one-liner): regex sweep for `sk-ant-…`, AWS access key ids (`AKIA…`/`ASIA…`),
`aws_secret_access_key`, PEM private-key headers, JWTs, GitHub/Slack/Stripe/OpenAI-style tokens, 64-hex
strings (32-byte keys) with and without `0x`, 86–88-character base58 strings (64-byte Solana keypairs),
`api_key|secret|token|password|private_key|mnemonic|seed_phrase = <16+ chars>`, and 12/24-word
lowercase mnemonic lines. Also `find` for `.env*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`,
`*.keystore`, `credentials`.

Result: **no secrets found.**

- Files on disk matching `.env*`: only `.env.example`, `.env.dev.example`, `.env.beta.example`,
  `.env.prod.example`; all four are the only `.env*` paths ever added in git history.
- `.env.dev.example` contains `ANTHROPIC_API_KEY=sk-ant-...` (literal placeholder); `.env.beta.example`
  contains `JUPITER_API_KEY=` (empty) and a comment that the Anthropic key is injected by the task
  definition; `.env.prod.example` contains no key variables at all. All other values are public URLs,
  enum values or numbers.
- The 40-hex (`0x…`) and 32–44-character base58 strings in `docs/ARCHITECTURE.md` are public contract
  and mint addresses (WETH, USDC, Multicall3, Uniswap QuoterV2/factory, Sushiswap router, Curve
  tricrypto, SOL/USDC mints), not keys.
- `.gitignore` covers `.env`, `.env.*` (with `!.env.example`, `!.env.*.example` exceptions),
  `data/history/*.jsonl`, `data/patterns.json`; `git check-ignore` confirmed `.env`, `.env.dev`,
  `.env.prod`, `.env.local`, `data/history/x.jsonl`, `data/patterns.json` are ignored.
- `.dockerignore` (added in this audit) mirrors those rules for the Docker build context.

### 2026-11-01 — re-run during the code-level scan (§8)

Same commands as §6, same scope. Result: **no secrets found.**

- First regex sweep: exit 0 with hits in test fixtures and documentation only, all placeholders:
  `packages/llm/src/providers/anthropic.test.ts` (`sk-ant-api03-secretsecretsecret`, `sk-ant-api03-abcdef`,
  the inputs of the redaction tests), `scripts/src/record-fixtures.test.ts` (`jup-test-key-do-not-print`,
  asserting the key is never printed), `infra/cdk/test/synth.test.ts` (a fake Secrets Manager ARN with the
  account id `123456789012`), and this file's own description of the sweep. `infra/cdk/cdk.out/`
  (git-ignored synth output) contains a staged copy of the repository plus asset hashes; it carries no
  `.env*` file and no `node_modules` (the Docker ignore rules and `ASSET_EXCLUDES` apply), which was
  checked explicitly.
- Mnemonic sweep: exit 1 (no matches).
- `find`: only the four `.env*.example` files. `git ls-files`: the same four files.
- The git-ignored `cdk.out/` and `apps/api/data/` paths are excluded from the sweep in §6 from now on
  (`--exclude-dir=cdk.out --exclude-dir=data`), so synth copies cannot mask or duplicate a hit.

## 6. How to re-run the audit

Dependencies (from the repo root):

```
pnpm audit                      # human-readable
pnpm audit --json               # all dependencies
pnpm audit --prod --json        # runtime dependencies only (what ships in the image)
pnpm -r outdated
pnpm licenses list
```

If an advisory appears: bump the direct dependency when the fix is in range; otherwise add a
`pnpm.overrides` entry in the root `package.json` scoped to the vulnerable range
(`"pkg@<vulnerable range>": "<fixed version>"`), run `pnpm install`, re-run the audit, and append a
dated entry to §4.

Secrets sweep (run from the repo root; exit status 1 means "no matches", which is the desired result):

```
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=coverage --exclude-dir=cdk.out --exclude-dir=data --exclude=pnpm-lock.yaml \
  -e 'sk-ant-[A-Za-z0-9_-]{8,}' \
  -e 'AKIA[0-9A-Z]{16}' -e 'ASIA[0-9A-Z]{16}' -e 'aws_secret_access_key' \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' \
  -e 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}' \
  -e 'ghp_[A-Za-z0-9]{36}' -e 'github_pat_[A-Za-z0-9_]{22,}' -e 'xox[baprs]-[A-Za-z0-9-]{10,}' \
  -e 'sk_(live|test)_[A-Za-z0-9]{16,}' -e 'sk-[A-Za-z0-9]{32,}' \
  -e '\b[0-9a-fA-F]{64}\b' -e '\b0x[0-9a-fA-F]{64}\b' -e '\b[1-9A-HJ-NP-Za-km-z]{86,88}\b' \
  -e '(api[_-]?key|secret|token|password|passwd|private[_-]?key|mnemonic|seed[_-]?phrase)["'"'"']?\s*[:=]\s*["'"'"']?[A-Za-z0-9+/_=-]{16,}' \
  . ; echo "exit=$?"
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude=pnpm-lock.yaml \
  -e '^\s*([a-z]{3,8} ){11,23}[a-z]{3,8}\s*$' . ; echo "exit=$?"
find . \( -path ./node_modules -o -path ./.git -o -path '*/node_modules' \) -prune -o \
  \( -name '.env' -o -name '.env.*' -o -name '*.pem' -o -name '*.key' -o -name '*.p12' -o -name '*.pfx' \
     -o -name 'id_rsa*' -o -name 'id_ed25519*' -o -name '*.keystore' -o -name '*.jks' -o -name 'credentials' \) -print
git ls-files | grep -Ei '(^|/)\.env|\.pem$|\.key$|secret'      # must list only the four *.example files
```

Expected: the first two greps exit 1, `find` lists only `.env*.example`, and the `git ls-files` line
lists only the four example files. Any hit on a 64-hex or base58 string must be a documented public
address. Known false positives of the first grep (all placeholders, see §5 2026-11-01): the
redaction-test inputs in `packages/llm/src/providers/anthropic.test.ts`, the fake key in
`scripts/src/record-fixtures.test.ts`, the fake secret ARN in `infra/cdk/test/synth.test.ts` and the
pattern list in this file.

Lint/type gates that are part of the security baseline: `pnpm lint` (eval ban, floating promises,
unsafe `any`) and `pnpm typecheck`.

The full code-level scan of the implemented packages ran on 2026-11-01 (§8); it verified every box
in §3 with file references and appended dated entries to §4 and §5. Re-run it (same scope and
method as §8) after any change to a boundary: a new route, WebSocket message, feed adapter, LLM
request field, env variable or CDK resource.

## 7. Reporting policy

If you find a vulnerability in this repository, please do not open a public issue with exploit details.
Use the repository's GitHub **Security → Report a vulnerability** (private security advisory) form so
the maintainers can triage and fix it before disclosure; if that is unavailable, open a GitHub issue
titled "security contact request" with no technical details and a maintainer will reach out through a
private channel. Reports are acknowledged as quickly as practicable, fixes are released with a dated
entry in §4/§5 of this document, and reporters are credited in the advisory unless they ask otherwise.
Remember that this is a paper-trading system: there are no funds at risk, so the most valuable reports
concern secret exposure, LLM cost abuse, denial of service, supply-chain weaknesses and anything that
could make production display misleading data.

## 8. Code-level scan (2026-11-01)

### 8.1 Scope

Every implemented package, read file by file: `apps/api` (config, server, logger, error handler,
CORS, security headers, body limit, static root and SPA fallback, WebSocket hub, routes, orchestrator,
pattern registry, token bucket), `packages/feeds` (registry and env schema, `fetchJson`,
`safeJsonParse`, reconnecting WebSocket client, CEX protocols, Jupiter and pool-discovery REST clients,
Solana account decoding, Ethereum viem client and boot checks, JSONL replay and recorder, feed
manager), `packages/llm` (prompt, digest validation, structured-output schema, double validation,
model allow-list, cost meter, Anthropic provider and SDK error mapping, miner), `packages/core`
(rule DSL schema and evaluator, wire schemas and `fromWire` converters, digest schema), `apps/web`
(API client, WebSocket client, every component for DOM sinks and external links), `infra/cdk` (stack,
per-environment config, synth tests) and `scripts` (argument parsing, file paths, outbound URLs).
Also: `pnpm audit`, the §6 secrets sweep, a grep for signing/broadcast APIs, and a check of the
git-ignored `cdk.out` image asset.

### 8.2 Method

SAST-style manual review against the §1 threat model and every §3 item, with the questions: where
does untrusted input enter (HTTP, WebSocket, venue payloads, RPC responses, account bytes, LLM
output, files under `DATA_DIR`, env), is it parsed through zod before use, what are the size, depth
and rate caps, what reaches a log line or a client response, and what can be built from request
input (URLs, paths, regexes, code). Library behaviour that the code relies on was checked in the
installed sources (`@fastify/websocket` always attaches a socket error listener; `ws` does not follow
redirects by default; viem embeds the request URL and body in transport errors; `secure-json-parse`
is not needed because `safeJsonParse` implements the same check). Each finding was patched minimally
and covered by a regression test; the repository gate (`pnpm typecheck && pnpm lint && pnpm test`)
was run after the patches.

### 8.3 Findings

| id  | severity | file:line (before the fix)                                                                                                                                                  | issue                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | fix                                                                                                                                                                                                                                                                                                                                                                                                                           | test                                                                                                                                                                                                                                                                                   |
| --- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S-1 | **High** | `packages/feeds/src/errors.ts:42` (`errorMessage`), reached from `packages/feeds/src/dex/ethereum/adapter.ts:134`, `dex/solana/onchain.ts:186`, `dex/solana/jupiter.ts:437` | viem puts the full request URL and the request body into every transport error (`HttpRequestError`, `TimeoutError`, `RpcRequestError`). `errorMessage(error)` copied that text verbatim into `FeedStatus.message`, which is served to anonymous clients by `GET /api/health` and the `feed_status` WebSocket event, rendered in the dashboard and written to the logs. With a hosted provider (`https://<provider>/v2/<KEY>`, the usual shape of `ETH_RPC_URL`) a single 429 or timeout would publish the provider key. `FeedHttpError` and the `invalid URL` errors of `assertAllowedUrl`/`createSolanaRpcClient` embedded URLs the same way. | `errorMessage` now passes the text through `redactUrls` (every `http(s)`/`ws(s)` URL becomes scheme + host; userinfo, path, query and fragment are dropped), collapses whitespace to one line and caps the result at `MAX_ERROR_MESSAGE_CHARS` (400). The two URL-validation errors withhold the raw value. All 35 call sites in `packages/feeds` and `apps/api` go through this function; nothing else formats a feed error. | `packages/feeds/src/errors.test.ts` (viem-style message keeps host and status, loses path/key; `FeedHttpError`; cap; non-Error values); `packages/feeds/src/dex/ethereum/ethereum.test.ts` "reports a provider failure without the RPC URL path" (adapter → status message end to end) |
| S-2 | Medium   | `infra/cdk/lib/arb-stack.ts:178`                                                                                                                                            | The ECS task environment set no `TRUST_PROXY`, so behind the ALB `request.ip` was the load balancer node's address for every client. The per-IP WebSocket cap (5) therefore allowed five dashboard connections per ALB node in total, and the mining token bucket (burst 2, 1 per 30 s) was shared by everyone, so one client could exhaust it for all (availability; §3.2 and §3.4 assumed the CIDR was set).                                                                                                                                                                                                                                 | The task definition sets `TRUST_PROXY` to the VPC CIDR (`vpc.vpcCidrBlock`, the only network the ALB forwards from). `TRUST_PROXY=true` remains rejected by the env schema.                                                                                                                                                                                                                                                   | `infra/cdk/test/synth.test.ts` "TRUST_PROXY is the VPC CIDR so request.ip is the client behind the ALB, never `true`" (all three environments)                                                                                                                                         |
| S-3 | Low      | `packages/core/src/rules/evaluate.ts:30`                                                                                                                                    | `evaluateExpr` recursed without a depth bound. The schema caps depth at 3 and a `PatternRule` cannot be built without it, but the evaluator is exported and was the one open item of §3.5 / §3.14 (defence in depth; a direct caller with an unvalidated expression could recurse until the stack overflowed).                                                                                                                                                                                                                                                                                                                                 | `evaluateExpr(expr, features, depth = 0)` throws `RuleTooDeepError` (new, in `packages/core/src/errors.ts`, extends `RuleError`) at any compound node whose children would sit below `RULE_LIMITS.maxDepth`, before recursing into them; `evaluateRule` propagates it. One existing unit test used a depth-4 expression directly and was adjusted to depth 3.                                                                 | `packages/core/src/rules/evaluate.test.ts`: exact-cap expression evaluates, depth 4 throws, a 100 000-level `not` chain throws `RuleTooDeepError` rather than `RangeError`, `evaluateRule` propagates                                                                                  |
| S-4 | Low      | `packages/core/src/wire.ts:11`                                                                                                                                              | `bigintString` (`^-?\d+$`) had no length cap, so `BigInt()` in the `fromWire` helpers, the JSONL replay reader and the pattern-store loader could be handed a megabyte of digits (bounded only by the 1 MiB line / 4 MiB file caps; operator-controlled files, no client path).                                                                                                                                                                                                                                                                                                                                                                | `.max(80)` (`MAX_BIGINT_STRING_CHARS`: 2^256 has 78 digits) before the regex.                                                                                                                                                                                                                                                                                                                                                 | `packages/core/src/wire.test.ts` "bigintString caps the length" (80 accepted, 81 and 10^6 rejected)                                                                                                                                                                                    |

Severity follows the §1.4 ranking: S-1 is secret leakage of a paid provider credential to anonymous
users (risk 1), S-2 is availability and cost control (risks 2 and 3), S-3 and S-4 are hardening with
no reachable exploit path in the shipped configuration.

### 8.4 Verified, not vulnerable

- **HTTP (`apps/api/src/server.ts`, `routes/*.ts`)**: 16 KiB `bodyLimit`; `text/plain` parser removed
  (415); every body, query and param parsed with `.strict()` wire schemas via `validate()` (400 with
  the zod issue list only, at most 20 issues); `?limit=` capped at 1 000; settings bounds; unknown
  routes JSON 404, wrong methods 405 with `Allow`; the error handler logs the full error server-side
  and sends `{ error: { code, message } }` (a 5xx message is the constant `internal error`; a 4xx
  message is Fastify's own text, never a stack or a path); CORS origin from config only (`*` rejected
  outside dev, origins validated as `scheme://host[:port]`); security headers (CSP `default-src
'self'`, `script-src 'self'`, `frame-ancestors 'none'`, `object-src 'none'`, nosniff, DENY,
  no-referrer, COOP/CORP, minimal Permissions-Policy, HSTS outside dev) on every response including
  404s; request log is method/url/status/ms only; `trustProxy` is `false` or a CIDR list, never `true`.
- **Static files (`routes/static.ts`)**: `root` resolved once at boot and required to be a directory,
  `wildcard: false`, `serveDotFiles: false`, `dotfiles: 'ignore'`; the SPA fallback calls
  `sendFile('index.html')` only, for GET/HEAD paths outside `/api` and `/ws` without an extension; no
  route builds a path from request input (`static.test.ts` covers `..`, `%2e%2e`, dotfiles).
- **WebSocket hub (`ws/hub.ts`)**: `maxPayload` 64 KiB, `perMessageDeflate: false`, global and
  per-IP caps (refused sockets get 1013/1008 and are never counted), 10 msg/s with burst 20 → 1008,
  binary frames → 1003, `safeJsonParse` + `ClientMessageSchema.strict()` → 1003, hello timeout 10 s,
  ping every 30 s and terminate after two missed pongs, one `JSON.stringify` per broadcast, slow
  consumers terminated above 1 MiB buffered, every socket has an error listener (the plugin attaches
  one). No `Origin` check is needed: there is no cookie or session, so cross-site WebSocket hijacking
  gains nothing an anonymous client does not already have.
- **Config and env (`config.ts`, `main.ts`)**: only the 44 known variables are read; everything is
  typed, bounded and enum-checked; `HISTORY_DIR`, `REPLAY_FILE`, `PATTERNS_FILE` must resolve inside
  `DATA_DIR`; `LLM_ENABLED` cannot be forced; `GATE_MODE` forced to `lr` in prod; `publicConfig()` and
  `bootSummary()` expose no key, URL or path; the parsed env object is never logged; the dynamic
  `import('@arb/llm')` is the only reference to the package and is reached only when enabled.
- **Rate limits and cost (`routes/patterns.ts`, `runtime/tokenBucket.ts`, `packages/llm/src/cost.ts`)**:
  403 in prod before any work, per-IP token bucket with an LRU bound of 10 000 keys, one run in
  flight (409), budget projected before the request and recorded after (429), `max_tokens` constant,
  periodic mining goes through the same miner; `PUT /api/models/selected` accepts allow-listed ids
  only (`isAllowedModel`).
- **Pattern store (`runtime/patternRegistry.ts`)**: file size cap 4 MiB, `safeJsonParse`, strict
  schema with per-chain and total caps, atomic temp-file + rename writes with mode 0644, `Map`
  keyed by server-generated ids; manual activation still requires the backtest bar.
- **Feeds — outbound (`util/fetchJson.ts`, `registry.ts`, `dex/solana/rpc.ts`, `dex/ethereum/client.ts`,
  `cex/*.ts`)**: every REST call names its allowed hosts (`api.jup.ag`, `api-v3.raydium.io`,
  `api.orca.so`, `dlmm.datapi.meteora.ag`, the Binance ping hosts), `https:` only, no userinfo,
  `redirect: 'error'`, timeout and body cap (1 MiB, 8 MiB for pool lists) enforced while streaming;
  exchange sockets are `wss:` against a per-protocol host list, `maxPayload` 1 MiB, handshake timeout,
  heartbeat watchdog, full-jitter backoff capped at 30 s, outbound throttle; `JUPITER_API_KEY` is
  attached only when the host is `api.jup.ag`; RPC clients expose only `getMultipleAccounts`,
  `getRecentPrioritizationFees`, `readContract`/`simulateContract`/`getFeeHistory` (all read-only).
- **Feeds — inbound**: every frame and body goes through a zod schema; prices converted with
  `toPositiveNumber`/`toNonNegativeNumber` (finite, range-checked); amounts matched with `^\d+$` then
  `BigInt`; symbols and route labels compared with `===` against constants; account bytes decoded
  with explicit length and discriminator checks before every offset read (`layouts.ts`), mint
  addresses verified against the SOL/USDC constants, decode failures invalidate the discovery cache
  instead of throwing out of the tick; `safeJsonParse` rejects prototype keys; JSONL lines capped at
  1 MiB and replay files at 512 MiB; the replay file and history directory are confined to the data
  root; prod never substitutes data (`manager.ts` throws on a fallback in prod and drops any
  simulated quote that still arrives).
- **LLM (`packages/llm`)**: the digest schema contains numbers, booleans and enums only; the system
  prompt is built from in-repo constants; the structured-output schema is unrolled to depth 3 with
  closed objects and enums; proposals are re-validated with the core schema (bounds, string lengths,
  venue ids from the registry, de-duplication) and ids are assigned by content hash; `stop_reason`
  `refusal` and `max_tokens` are handled without throwing into the client; `parsed_output` parse
  errors never throw; SDK errors are mapped to kind/status/type/request id, bodies and headers are
  never copied, and `sk-ant-` strings are redacted from any detail; the API key is given to the SDK
  constructor only and never appears in a thrown message or a log line (`anthropic.test.ts`,
  `main.test.ts`).
- **Core**: `ExprSchema` is unrolled, so `safeParse` on a 100 000-level nesting cannot overflow;
  `capRule` enforces depth ≤ 3 and ≤ 8 conditions inside the schema; string lengths and numeric
  bounds on every rule field; `canonicalJson`/`fnv1a32` for ids; no `eval`, no `Function`, no
  `new RegExp(` anywhere in `packages/*`, `apps/*` or `scripts` (grep).
- **Dashboard (`apps/web`)**: no `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `document.write`,
  `window.open` or `<a>` element at all (no external links, so no `rel` concern); every REST
  response and WebSocket frame is parsed with the wire schemas and failures surface as UI errors
  rather than exceptions; model text (`hypothesis`, refusal reason, notes) is rendered as React text;
  the WebSocket URL is derived from the page origin only.
- **Infra (`infra/cdk`)**: see §3.12; additionally the image asset honours `.dockerignore` plus
  `ASSET_EXCLUDES` (checked on disk: the staged copy has no `.env*` and no `node_modules`), the
  Dockerfile runs as `app`, the health check hits `/api/health` only, prod has termination protection,
  logs are retained, and `cdk.json` keeps `@aws-cdk/core:checkSecretUsage` on.
- **Scripts**: `backtest.ts` and `record-fixtures.ts` parse their arguments with zod, write only to
  paths the operator passes (`path.resolve`, no shell, no `child_process`), fetch only constant URLs
  (plus `SOLANA_RPC_URL` from env for the Solana RPC probe), and never print `JUPITER_API_KEY`
  (`record-fixtures.test.ts`).

### 8.5 Dependency audit

`pnpm audit --json` and `pnpm audit --prod --json` on 2026-11-01: **0 vulnerabilities** (505
dependencies in total, 209 runtime). Details in §4.

### 8.6 Secrets sweep

§6 commands re-run on 2026-11-01: **no secrets**; the only regex hits are documented test
placeholders. Details in §5.

### 8.7 Paper-only invariant

```
grep -rnE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=cdk.out --exclude=pnpm-lock.yaml \
  -e 'sendTransaction|signTransaction|sendRawTransaction|eth_sendRawTransaction|Keypair|privateKey|private_key|walletClient|createWalletClient|signMessage|signTypedData|mnemonicToAccount|privateKeyToAccount|generateKeyPair|signAndSend|sendAndConfirm|secp256k1|ed25519|nacl\.sign' \
  packages apps infra scripts e2e playwright.config.ts package.json ; echo "exit=$?"
```

Result on 2026-11-01: `exit=1` (no match in any source, test, fixture or config file). The only
occurrences of `sendTransaction`/`signTransaction` in the repository are the prose of `AGENTS.md`
invariant 1, `docs/BLOCKCHAIN_PRINCIPLES.md` and this file. The chain SDKs are imported only in
`packages/feeds/src/dex/ethereum/*` (viem `createPublicClient`, `readContract`, `simulateContract`,
`getFeeHistory`) and `packages/feeds/src/dex/solana/*` (`@solana/kit` `createSolanaRpc`,
`getMultipleAccounts`, `getRecentPrioritizationFees`, address codecs); `SolanaRpcLike` narrows the
RPC surface to those two read methods, and no wallet, signer or account type is imported anywhere.

### 8.8 Remaining recommendations (out of scope for this scan)

| id   | recommendation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | why it was not done here                                                                                                                                                                                                                                                                            |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R-1  | Put the mutating endpoints (`PUT /api/chain`, `PUT /api/paper/settings`, `POST /api/paper/reset`, `PUT /api/patterns/:id`, `POST /api/patterns/mine`, `PUT /api/models/selected`) behind authentication (ALB OIDC/Cognito, or a bearer token checked in a `preHandler`) before any deployment that is reachable from the internet. Today an anonymous client can switch the shared view, change paper settings, reset the ledger and spend LLM budget (bounded by the daily budget and the per-IP bucket). | The dashboard is a public, cookie-less demo by design (§1.2 lists only DoS, cost abuse and scraping for the anonymous actor); adding auth changes the API contract and the UI and needs a product decision (ADR), not a scan patch. The cost control (budget, 403 in prod, rate limit) is in place. |
| R-2  | Harden `infra/docker/docker-compose.yml`: publish on loopback (`127.0.0.1:8787:8787`, dev uses `CORS_ORIGIN=*`), `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `read_only: true` with `tmpfs: /tmp` and a volume for `/app/data`, `mem_limit`, `pids_limit`.                                                                                                                                                                                                                                | `infra/docker` was outside the files this scan may edit; the ECS task definition already has the equivalent settings (§3.12/§3.13).                                                                                                                                                                 |
| R-3  | Add the CI workflow of §3.11 (`pnpm install --frozen-lockfile`, `pnpm audit --prod --audit-level=moderate`, lint, typecheck, test, the §6 sweep) so the gate and the audit run on every PR.                                                                                                                                                                                                                                                                                                                | No `.github/workflows` exists yet; adding CI is an infrastructure task with its own secrets and permissions review.                                                                                                                                                                                 |
| R-4  | §3.1 item 1: in prod, require RPC hosts to match an operator allow-list (or be private VPC addresses) rather than any `https:` host.                                                                                                                                                                                                                                                                                                                                                                       | Needs a new env variable and a contract change in `docs/ENVIRONMENTS.md` (not editable by this scan); RPC URLs come from trusted env only, so the exposure is misconfiguration, not SSRF.                                                                                                           |
| R-5  | Tighten the CSP `connect-src` from `'self' ws: wss:` to `'self'` once the supported browsers are confirmed to match same-origin `ws(s):` under `'self'` (all current Chrome/Firefox/Safari releases do).                                                                                                                                                                                                                                                                                                   | Behavioural change for old browsers; exfiltration over WebSocket already requires script execution, which `script-src 'self'` blocks.                                                                                                                                                               |
| R-6  | Consider trimming `GET /api/health` for anonymous callers (it reports `env`, `version`, per-feed health and a one-line error message per feed, now URL-redacted) or restricting it to the ALB health checker and operators.                                                                                                                                                                                                                                                                                | Operational visibility was a design goal; after S-1 the messages carry no secret, and the ALB uses this endpoint for health checks.                                                                                                                                                                 |
| R-7  | §3.12 last item: emit `llm_*` metrics (EMF on stdout) from the miner so that a prod alarm on their _presence_ can exist.                                                                                                                                                                                                                                                                                                                                                                                   | The API emits no custom metrics today; adding EMF output is a feature with cost/retention implications, not a security patch.                                                                                                                                                                       |
| R-8  | Stream `REPLAY_FILE` instead of reading up to 512 MiB into memory and splitting it.                                                                                                                                                                                                                                                                                                                                                                                                                        | Operator-controlled file under `DATA_DIR`; a change to the replay adapter's IO model is out of scope.                                                                                                                                                                                               |
| R-9  | §3.11 supply chain: `minimumReleaseAge`, `packageManager` integrity hash, Docker base image by digest.                                                                                                                                                                                                                                                                                                                                                                                                     | Unchanged from 2026-10-31; these are policy settings in `pnpm-workspace.yaml`, `package.json` and the Dockerfile.                                                                                                                                                                                   |
| R-10 | Deployments that do not use `infra/cdk` (compose, a bare host behind a proxy) must set `TRUST_PROXY` to the proxy's address range themselves, otherwise the per-IP caps apply to the proxy (S-2).                                                                                                                                                                                                                                                                                                          | Documentation for other deployment paths lives in `docs/AWS_DEPLOYMENT.md`/`apps/api/README.md`, outside this scan's edit scope.                                                                                                                                                                    |
