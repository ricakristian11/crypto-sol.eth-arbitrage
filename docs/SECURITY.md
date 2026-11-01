# Security

This document is the security baseline for the repository: the threat model, what the current
configuration and design already guarantee, the checklist the not-yet-written packages must satisfy,
and the audit logs. It is updated whenever an audit runs (see §6).

The system is **paper-trading only**. There is no signer, no private key type, no `sendTransaction`
anywhere, and ADR-0002 forbids adding one. Nothing in this repository can move funds. The security
work therefore concentrates on the things that *can* go wrong in a keyless, read-only market-data
system that calls a paid LLM API and serves a public dashboard.

## 1. Threat model

### 1.1 Assets

| Asset | Why it matters |
|---|---|
| `ANTHROPIC_API_KEY` (dev/beta only) | Leakage = someone else's bill, and the key can be used to exfiltrate prompts. The single most valuable secret in the system. |
| RPC URLs / provider keys (`SOLANA_RPC_URL`, `ETH_RPC_URL`, `JUPITER_API_KEY`) | Paid or rate-limited endpoints; leakage = quota theft; a private node URL leaks network layout. |
| AWS credentials and the ECS task role | Only ever held by AWS itself (task role); must carry the minimum permissions. |
| Availability of the dashboard and API | The public surface. A DoS costs money (Fargate, LLM) and credibility. |
| LLM spend | Every `POST /api/patterns/mine` costs real money; the daily budget is a financial control. |
| Integrity of displayed data in prod | Prod must never show simulated data as live, and must never show tampered or spoofed quotes. |
| The build and dependency chain | A compromised dependency runs with the API's network access and secrets. |
| Paper trade history and pattern store | Low value (reproducible), but tampering would mislead operators. |

### 1.2 Actors

| Actor | Capability | Motivation |
|---|---|---|
| Anonymous internet user | Hits the ALB: REST, WebSocket, static files | DoS, cost abuse (mining endpoint), data scraping, probing for traversal/SSRF |
| Exchange / DEX API / RPC node (external data source) | Sends arbitrary bytes over WS/REST we connect to | Usually benign; could be compromised, buggy, or malicious (oversized payloads, hostile JSON, prompt-injection text in symbol names) |
| The LLM (Claude) | Returns structured output we parse | Not adversarial, but its output is untrusted by construction (hallucinated features, extreme numbers, oversized rules) |
| Upstream npm maintainer / registry | Publishes code we run at build time and at runtime | Supply-chain compromise |
| Operator / contributor | Has repo write access, runs deploys | Accidental secret commit, misconfiguration (e.g. `CORS_ORIGIN=*` in prod, `FEEDS=simulated` in prod) |
| Insider with AWS access | Can read Secrets Manager | Out of scope beyond least privilege and audit logging |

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
implementation (see checklist)** = the design mandates it, the code is not written yet, and the
post-implementation scan will verify it.

| Vulnerability class | How it is avoided | Where |
|---|---|---|
| Loss of funds, key theft | No signer, no private-key type, no transaction broadcasting; paper engine only. Any PR adding one violates a hard invariant. | **guaranteed**: `AGENTS.md` invariant 1, ADR-0002, `docs/BLOCKCHAIN_PRINCIPLES.md`; verified by grepping for `sendTransaction`/`signTransaction` (none) |
| Secrets committed to git | `.env` and `.env.*` ignored; only `*.example` files with placeholders are tracked; data dirs ignored | **guaranteed**: `.gitignore` lines 6–11; §5 secrets scan |
| Secrets baked into Docker image layers | Build context excludes `.env*`, `*.pem`, `*.key`, `.git`, `node_modules`, `data/`; runtime stage copies only the pruned API output | **guaranteed**: `.dockerignore` (root), `infra/docker/Dockerfile` (`COPY --from=build /out/api`) |
| Secrets in compose / task definitions | `docker-compose.yml` carries only non-secret dev values; `env_file` is commented out; beta/prod inject `ANTHROPIC_API_KEY` from Secrets Manager | **guaranteed**: `infra/docker/docker-compose.yml`; `.env.beta.example` comment; `docs/agents/deploy.md` step 5 |
| Secrets in CloudFormation templates | CDK context flag `@aws-cdk/core:checkSecretUsage` makes synth fail on plaintext secret usage | **guaranteed**: `infra/cdk/cdk.json` |
| LLM cost in prod | Prod never loads `@arb/llm`; `LLM_ENABLED` is derived and cannot be forced; `POST /api/patterns/mine` and `PUT /api/models/selected` are 403 in prod | design in `docs/ENVIRONMENTS.md`, `docs/LLM_PATTERNS.md`; **required of implementation (see checklist)** |
| LLM cost in dev/beta | `LLM_DAILY_BUDGET_USD` hard stop metered from `response.usage`; one request per mining run; mock provider for CI | design in `docs/LLM_PATTERNS.md`; **required of implementation (see checklist)** |
| LLM executes or hallucinates | Model returns rules in a closed DSL over a closed feature enum; zod-validated, depth ≤ 3, ≤ 8 conditions; backtested before activation; no tool use | ADR-0004, `docs/ARCHITECTURE.md` §3.7, §5.2; **required of implementation (see checklist)** |
| Prompt injection via market data | Digest contains only numbers and enum values; venue names come from the in-repo registry, never from exchange payloads; model output is untrusted and validated | `docs/LLM_PATTERNS.md`; **required of implementation (see checklist)** |
| `eval` / `Function` / implied eval | Banned repository-wide by ESLint; the rule DSL is evaluated by a tree walker | **guaranteed**: `eslint.config.js` (`no-eval`, `no-implied-eval`, `no-new-func`, plus `@typescript-eslint/no-implied-eval` from `recommendedTypeChecked`) |
| Unhandled promise rejections, unsafe `any` flows | Type-aware lint: `no-floating-promises`, `no-misused-promises`, `recommendedTypeChecked` (`no-unsafe-*`), `switch-exhaustiveness-check`, `no-non-null-assertion` | **guaranteed**: `eslint.config.js` |
| Type confusion at boundaries | `strict`, `noUncheckedIndexedAccess`, `useUnknownInCatchVariables`, `verbatimModuleSyntax`, `isolatedModules` | **guaranteed**: `tsconfig.base.json` |
| Lifecycle scripts from dependencies (supply chain) | pnpm 10 does not run dependency `preinstall`/`install`/`postinstall` scripts unless allow-listed; only `esbuild` is allow-listed. Inventory of packages that declare such scripts: `esbuild` (allowed), `tsx` and `vite` declare none (see §4) | **guaranteed**: root `package.json` `pnpm.onlyBuiltDependencies: ["esbuild"]`; `node_modules/.modules.yaml` `pendingBuilds: []` |
| Unpinned dependencies | Every dependency is an exact version; lockfile committed; Docker installs with `--frozen-lockfile`; overrides pin the two patched transitives | **guaranteed**: all `package.json` files, `pnpm-lock.yaml`, `infra/docker/Dockerfile`, root `package.json` `pnpm.overrides` |
| Wrong package manager / Node version | `packageManager: pnpm@10.28.0`, `engines.node >=22.12.0`, `engine-strict=true`; Dockerfile activates the same pnpm via corepack | **guaranteed**: root `package.json`, `.npmrc`, `infra/docker/Dockerfile` |
| Insecure registry settings | Registry is `https://registry.npmjs.org/`; no `strict-ssl=false`, no `http:` registry, no `dangerously-allow-all-builds` | **guaranteed**: `.npmrc`, `pnpm config` (checked 2026-10-31) |
| Container runs as root | `USER app` (system user, no shell needed); `NODE_ENV=production`; health check hits `/api/health` only | **guaranteed**: `infra/docker/Dockerfile` |
| Container escalation (`privileged`, extra capabilities) | compose declares no `privileged`, no `cap_add`, no host mounts | **guaranteed**: `infra/docker/docker-compose.yml`; `cap_drop`, `read_only`, `no-new-privileges` are **required of implementation** (CDK task definition / compose hardening, see checklist) |
| Tests reaching the network | Playwright `baseURL` and both `webServer`s are `127.0.0.1` with `FEEDS=simulated LLM_PROVIDER=mock`; vitest projects have no network setup; AGENTS.md invariant 6 forbids network in tests | **guaranteed**: `playwright.config.ts`, `vitest.config.ts`; a fetch/WebSocket stub in test setup is **required of implementation** |
| Dev proxy to untrusted hosts | Vite dev proxy targets `127.0.0.1:<API_PORT>` only | **guaranteed**: `apps/web/vite.config.ts` |
| Path traversal in static serving | `@fastify/static` with `root` pinned to the built dashboard; `..` and `%2e%2e` return 404 (verified 2026-10-31 against `@fastify/static@10.1.8` + `glob@14.0.3`) | library behaviour verified; wiring is **required of implementation (see checklist)** |
| SSRF | Outbound URLs come only from the venue registry in `packages/feeds` and from zod-validated env allow-lists; no endpoint accepts a URL | `docs/ENVIRONMENTS.md`; **required of implementation (see checklist)** |
| WebSocket DoS | Max payload, max connections, per-IP rate limit, heartbeat timeout, close on invalid JSON | **required of implementation (see checklist)** |
| HTTP DoS / injection | Body size limit, zod on every body/query, CORS from config, security headers, no stack traces to clients | **required of implementation (see checklist)** |
| Rule-DSL DoS | Depth/size caps enforced in zod *before* evaluation; evaluator is iterative or depth-bounded | **required of implementation (see checklist)** |
| Prototype pollution | Never deep-merge untrusted objects; `JSON.parse` + zod `.strict()` only | **required of implementation (see checklist)** |
| ReDoS | No user-controlled regular expressions; feed parsers use zod, not regex over payloads | **required of implementation (see checklist)** |
| Log hygiene | pino with redaction of `authorization`, `*apiKey*`, `*_KEY`, `*secret*`; never log the env object | **required of implementation (see checklist)** |
| Misleading data in prod | `FEEDS_FALLBACK=none` in prod; `FEEDS=simulated` rejected in prod unless `ALLOW_SIMULATED_IN_PROD=true`; every quote carries `source`; a down feed is reported as down | `docs/ENVIRONMENTS.md`, AGENTS.md invariant 4; **required of implementation (see checklist)** |
| Cloud blast radius | Task role limited to CloudWatch Logs and reading its own secrets; RPC node security groups accept traffic only from the app SG; no public RPC ports | `docs/AWS_DEPLOYMENT.md`; **required of implementation (see checklist)** |

## 3. Implementation checklist

The later full-code scan verifies each item against `packages/feeds`, `packages/llm`, `apps/api`,
`apps/web` and `infra/cdk`. Tick an item only with a file reference next to it.

### 3.1 SSRF and outbound connections
- [ ] RPC and exchange URLs are read only from env (`SOLANA_RPC_URL`, `ETH_RPC_URL`, optional `*_WS_URL`) and validated at boot with zod: `https:`/`wss:` required outside dev, host must match an allow-list or be a private address only in prod. Comma-separated lists are split and validated per entry. (partial: scheme (`https:` outside dev) and userinfo checks in packages/feeds/src/registry.ts `checkUrl` and apps/api/src/config.ts; no host allow-list / private-address check in prod yet)
- [x] No REST or WS endpoint accepts a URL, hostname, venue endpoint or "custom RPC" from a client. Venue → URL mapping lives in `packages/feeds/src/registry.ts` and is not writable at runtime. (apps/api/src/routes/*.ts: strict zod bodies/queries only; packages/feeds/src/registry.ts)
- [x] `JUPITER_API_KEY` and friends are sent only to the documented host (`api.jup.ag`), never to a host derived from data. (packages/feeds/src/dex/solana/jupiter.ts `get()`: the header is attached only when the host is `api.jup.ag`)
- [x] Every outbound call uses `withRetry` + `RateLimiter` (`packages/feeds/src/util/*`) and a timeout; a test covers each adapter without network. (packages/feeds/src/util/{retry,rateLimiter,fetchJson,reconnectingWebSocket}.ts used by cex/*.ts, dex/solana/{jupiter,discovery,onchain}.ts, dex/ethereum/{adapter,client}.ts; each adapter has a *.test.ts with fake fetch/sockets)

### 3.2 WebSocket server (`/ws`)
- [x] `@fastify/websocket` configured with `maxPayload` ≤ 64 KiB and `perMessageDeflate: false`. (apps/api/src/ws/hub.ts `registerHub`: 64 KiB, `perMessageDeflate: false`)
- [x] A global connection cap (default 100) and a per-IP cap (default 5) measured from `request.ip` with `trustProxy` set only to the ALB range. (apps/api/src/ws/hub.ts `handleConnection`, `WS_MAX_CONNECTIONS*` in apps/api/src/config.ts, `TRUST_PROXY` CIDR list)
- [x] Per-connection inbound rate limit (e.g. 10 messages/s); excess → close `1008`. (apps/api/src/ws/hub.ts `takeToken` (10/s, burst 20) → 1008)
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
- [x] `PUT /api/paper/settings` bounds: `notionalUsd` ∈ [1, 1e6], `minNetBps` ∈ [0, 1e4]; `GET /api/paper/trades?limit=` capped (≤ 1000). (apps/api/src/routes/paper.ts `SettingsBodySchema`, `MAX_TRADES_LIMIT`)
- [x] Request logging excludes headers (`authorization`, cookies) and bodies. (apps/api/src/logger.ts `req` serializer, server.ts onResponse hook)

### 3.5 Rule DSL and LLM output
- [x] The zod schema for `PatternRule` enforces depth ≤ 3 and ≤ 8 conditions **inside the schema** (`superRefine` counting nodes) so an oversized rule is rejected before `evaluateRule` ever runs. (packages/core/src/rules/schema.ts `capRule` superRefine, unrolled `ExprSchema`)
- [ ] `evaluateRule` is depth-bounded (explicit depth parameter, throws `RuleTooDeep`) even though the schema already caps it; defence in depth. (not implemented: packages/core/src/rules/evaluate.ts recurses without a depth parameter; only the schema caps depth)
- [x] Numeric fields have bounds (`value` finite, `minNetBps`, `maxNotionalUsd`, `expectedEdgeBps`, `confidence ∈ [0,1]`); strings (`id`, `name`, `hypothesis`) have max lengths (64 / 80 / 500). (packages/core/src/rules/schema.ts `ruleBody` (hypothesis ≤ 400))
- [x] `FeatureName` is a `z.enum` built from the closed list; the LLM cannot reference anything else. (packages/core/src/rules/schema.ts, packages/llm/src/schema.ts `LlmCondSchema`)
- [x] Rule ids are generated server-side (not taken from model output) so they cannot collide with or overwrite existing rules. (packages/llm/src/schema.ts: `LlmPatternSchema` has no id, `normalizeRule` assigns it)
- [x] `stop_reason === 'refusal'` and `'max_tokens'` paths tested; a non-JSON or schema-invalid response yields zero rules and a logged event, never an exception to the client. (packages/llm/src/providers/anthropic.ts + anthropic.test.ts; the API answers 502 `invalid_model_output` / 200 with `refused` and no stack, apps/api/src/runtime/orchestrator.ts `mapLlmError`)

### 3.6 Prompt injection via market data
- [x] `buildDigest()` emits only numbers, booleans and values from closed enums (`Chain`, `VenueId`, `FeatureName`). No free-text field from any external payload (exchange symbol names, pool labels, error messages) reaches the prompt. (packages/core/src/digest.ts + `MarketDigestSchema`; packages/llm/src/prompt.test.ts asserts registry enums only)
- [x] Venue labels in the digest come from `packages/core/src/venues.ts`, not from feed messages. (packages/llm/src/prompt.ts `venueLines` uses core `venuesForChain`)
- [x] Model output is never echoed into a later prompt, a log at `info` or above, or the UI without passing the schema; `hypothesis` is rendered as text (React escapes it), never as HTML or Markdown-with-HTML. (packages/llm/src/miner.ts and providers/anthropic.ts log counts/categories only; apps/web renders `hypothesis` as text (no innerHTML))
- [x] The system prompt is a constant in `packages/llm/src/prompt.ts` with no interpolation. (`buildSystemPrompt` interpolates in-repo constants only; prompt.test.ts asserts it is stable and id/timestamp-free)

### 3.7 Cost abuse
- [x] `LLM_DAILY_BUDGET_USD` enforced server-side in `packages/llm/src/cost.ts` before each request (projected cost from `max_tokens` + cached input) and after (actual usage). Over budget → 429 from `POST /api/patterns/mine`. (packages/llm/src/cost.ts `ensureBudget`/`record`, providers/anthropic.ts projection; apps/api/src/runtime/orchestrator.ts maps `BudgetExceededError` → 429)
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
- [x] The parsed env object is never logged; boot logs print only `APP_ENV`, `FEEDS`, `GATE_MODE`, `LLM_PROVIDER`, `LLM_MODEL` and whether a key is *present* (boolean). (apps/api/src/config.ts `bootSummary` (booleans for key presence), apps/api/src/main.ts)
- [x] RPC URLs are logged with userinfo and query string stripped (provider keys often live there). (RPC URLs are never logged; userinfo is rejected at boot (apps/api/src/config.ts, packages/feeds/src/registry.ts `checkUrl`); only exchange `wss:` URLs appear in packages/feeds/src/util/reconnectingWebSocket.ts logs)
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
- [ ] Task execution role: pull image + write to its own log group + `secretsmanager:GetSecretValue` on the specific secret ARNs (and `kms:Decrypt` on the CMK). Nothing else.
- [ ] Task role: **no** AWS permissions (the app calls no AWS API at runtime). If EMF metrics are emitted via stdout, no permission is needed.
- [ ] Security groups: ALB SG accepts 443 from the internet (optionally restricted); app SG accepts 8787 only from the ALB SG; node SGs (Solana 8899/8900, Ethereum 8545/8546) accept only from the app SG; no public RPC ports; egress from the app SG restricted to 443 plus the node ports inside the VPC.
- [ ] Fargate task: `readonlyRootFilesystem: true` with an ephemeral `/tmp` and (if `HISTORY_DIR` is used) a dedicated volume; `linuxParameters.initProcessEnabled`; no `privileged`; `user: 'app'`.
- [ ] Secrets are referenced via `ecs.Secret.fromSecretsManager`, never `environment`; `cdk synth` output contains no secret value (`@aws-cdk/core:checkSecretUsage` is already on).
- [ ] Prod task definition has no `ANTHROPIC_API_KEY` or `LLM_*` entries at all; `synth.test.ts` asserts this.
- [ ] CloudWatch alarms: feed down > 5 min, 5xx rate, and `llm_*` metrics present in prod (must be absent).

### 3.13 Container hardening
- [ ] compose and ECS: `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, `read_only: true` + `tmpfs: /tmp`, memory and PID limits.
- [ ] compose publishes the port on loopback for local runs (`127.0.0.1:8787:8787`) because dev uses `CORS_ORIGIN=*`.
- [x] Node runtime flags: evaluate `--disallow-code-generation-from-strings`. It blocks `eval`/`new Function` at runtime, but Fastify's `ajv` and `fast-json-stringify` compile route schemas with `new Function`; it is only safe if the API passes no `schema` objects to Fastify (zod-only validation, `serializerOpts` untouched). Decide, document, and test the chosen configuration in the API's boot test. (decided against: find-my-way compiles param objects with `new Function`; documented in apps/api/README.md and apps/api/src/main.test.ts boot test)
- [ ] `node --max-old-space-size` sized to the task memory so a leak crashes fast instead of swapping.

### 3.14 Tests that prove the above (no network)
- [x] WS: oversized frame → close; invalid JSON → close; > per-IP cap → refused; heartbeat miss → terminate. (apps/api/src/ws/hub.test.ts)
- [x] HTTP: body > limit → 413; unknown field in body → 400; `..` path → 404; 404/405 shapes; error handler hides stack. (apps/api/src/routes/routes.test.ts, apps/api/src/routes/static.test.ts)
- [ ] Rules: depth 4 and 9 conditions rejected by the schema; evaluator refuses depth > cap even if called directly. (partial: schema tests in packages/core/src/rules/schema.test.ts and packages/llm/src/schema.test.ts; no evaluator depth cap test because the evaluator has no cap)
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

| # | Package | Installed | Vulnerable | Fixed in | Advisory | Path(s) | Disposition |
|---|---|---|---|---|---|---|---|
| 1 | `minimatch` | 10.2.6 | `<11.0.1` | `>=11.0.1` | GHSA-g3hv-75wg-m249 / CVE-2026-118764, "potential denial of service via globparts amplification" | `.>eslint>minimatch` (dev); `apps/api>@fastify/static>glob>minimatch` (prod) | **Patched** via `pnpm.overrides` `"minimatch@>=9.0.0 <11.0.1": "11.0.3"` |
| 2 | `glob` | 13.0.6 | `>=9.0.0 <=14.0.1` | `>=14.0.2` | GHSA-3g3m-2fjr-6pw4 / CVE-2026-118773, "AbortSignal cancellation bypass allows post-timeout filesystem traversal" | `apps/api>@fastify/static>glob` (prod) | **Patched** via `pnpm.overrides` `"glob@>=9.0.0 <14.0.2": "14.0.3"` |

Why overrides rather than direct bumps: `eslint@10.14.0` (latest) still declares `minimatch@^10.2.6` and
`@fastify/static@10.1.8` (latest) still declares `glob@^13.0.0`, so no direct-dependency bump fixes
either. The fixes exist only in the next major of each transitive, which is why a cross-major override
was necessary.

Compatibility evidence gathered before overriding:
* `@fastify/static` uses `glob('**/**', { cwd, absolute, follow, nodir, dot, ignore })` only when
  `wildcard: false`; all of those options exist unchanged in glob 14. A smoke test
  (`Fastify` + `@fastify/static` + `wildcard: false` + `app.inject`) served files correctly and returned
  404 for `/../package.json` and `/%2e%2e/%2e%2e/package.json` with glob 14.0.3.
* `eslint` uses `new Minimatch(pattern, { dot: true }).match(path[, partial])`; the `require` entry point
  and the `dot` option exist in minimatch 11. ESLint runs end-to-end with minimatch 11.0.3 (ignore
  patterns resolve correctly; `pnpm exec eslint . --ignore-pattern 'packages/core/**'` exits 0 while
  `packages/core` is still being written).
* Engines for all four replacement packages (`glob@14.0.3`, `minimatch@11.0.3`, `path-scurry@3.0.0`,
  `@isaacs/nonrecursive-glob-match@1.0.3`) are `18 || 20 || >=22`.
* Patched versions were published 2026-10-27/28 (3–4 days before this audit). The latest patch of each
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

| Package | Current | Latest | Note |
|---|---|---|---|
| `@playwright/test` (dev) | 1.63.0 | 1.64.1 | minor; bump at leisure |
| `@types/node` (dev) | 22.20.5 | 26.6.6 | types only; deliberately kept on the 22 line to match the Node 22 runtime |
| `typescript` (dev) | 6.0.3 | 7.0.2 | major; not a security item |

`pnpm licenses list`: 411 packages; MIT 330, Apache-2.0 27, ISC 25, BSD-2/3 16, BlueOak-1.0.0 5
(glob/minimatch family), MPL-2.0 3 (`lightningcss`, a dev-only Tailwind dependency, file-level
copyleft, acceptable), MIT-0 2, CC0-1.0 1, Unlicense 1 (`fast-sha256`), one combined
`MIT AND ISC AND BSD-3-Clause` (`victory-vendor`). No GPL/AGPL/SSPL/unknown licenses.

Lifecycle scripts: with pnpm 10 no dependency install script runs unless listed in
`pnpm.onlyBuiltDependencies`. The only installed package that declares one is `esbuild@0.28.2`
(`postinstall: node install.js`), and it is the only allow-listed entry. `node_modules/.modules.yaml`
records `pendingBuilds: []`.

Deferred items: none.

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
* Files on disk matching `.env*`: only `.env.example`, `.env.dev.example`, `.env.beta.example`,
  `.env.prod.example`; all four are the only `.env*` paths ever added in git history.
* `.env.dev.example` contains `ANTHROPIC_API_KEY=sk-ant-...` (literal placeholder); `.env.beta.example`
  contains `JUPITER_API_KEY=` (empty) and a comment that the Anthropic key is injected by the task
  definition; `.env.prod.example` contains no key variables at all. All other values are public URLs,
  enum values or numbers.
* The 40-hex (`0x…`) and 32–44-character base58 strings in `docs/ARCHITECTURE.md` are public contract
  and mint addresses (WETH, USDC, Multicall3, Uniswap QuoterV2/factory, Sushiswap router, Curve
  tricrypto, SOL/USDC mints), not keys.
* `.gitignore` covers `.env`, `.env.*` (with `!.env.example`, `!.env.*.example` exceptions),
  `data/history/*.jsonl`, `data/patterns.json`; `git check-ignore` confirmed `.env`, `.env.dev`,
  `.env.prod`, `.env.local`, `data/history/x.jsonl`, `data/patterns.json` are ignored.
* `.dockerignore` (added in this audit) mirrors those rules for the Docker build context.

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
grep -rInE --exclude-dir=node_modules --exclude-dir=.git --exclude-dir=dist --exclude-dir=coverage --exclude=pnpm-lock.yaml \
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
address.

Lint/type gates that are part of the security baseline: `pnpm lint` (eval ban, floating promises,
unsafe `any`) and `pnpm typecheck`.

**A full code-level scan runs again after the `feeds`, `llm`, `api` and `web` packages are
implemented**, verifies every box in §3 with file references, and appends dated entries to §4 and §5
of this file.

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
