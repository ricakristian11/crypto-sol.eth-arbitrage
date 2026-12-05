/**
 * Fastify server factory (ARCHITECTURE §6, SECURITY §3.4/§3.10). `buildServer` returns an instance
 * that is not listening, so tests use `app.inject()`; `onReady` starts the orchestrator and
 * `app.close()` is a full shutdown: the `preClose` hooks close the WebSocket hub and stop the
 * orchestrator (recorder and pattern registry flushed) before the HTTP server drains, and the drain
 * itself is cut after `HTTP_DRAIN_GRACE_MS`.
 */
import fastifyCors from '@fastify/cors';
import { systemClock, type Clock, type RandomFn, type TimerHandle } from '@arb/feeds';
import fastify, {
  LogController,
  type FastifyBaseLogger,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
} from 'fastify';
import type { AppConfig } from './config.js';
import { HttpError } from './errors.js';
import type { AppLogger } from './logger.js';
import { Orchestrator, type LlmLoader, type OrchestratorDeps } from './runtime/orchestrator.js';
import { registerRoutes } from './routes/index.js';
import { isSpaPath, registerStatic, sendIndex } from './routes/static.js';
import { registerHub, type Hub } from './ws/hub.js';

/** SECURITY §3.4: no endpoint needs more than a few hundred bytes. */
export const BODY_LIMIT_BYTES = 16 * 1024;

/** Dashboard CSP: same-origin everything, inline styles for the chart library, ws(s) for `/ws`. */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self' ws: wss:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'content-security-policy': CONTENT_SECURITY_POLICY,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'permissions-policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
};

export const HSTS_HEADER = 'max-age=31536000; includeSubDomains';

/**
 * How long in-flight HTTP requests get to finish once the server is closing. The REST handlers are
 * synchronous; only a mining call (a provider request of up to minutes) can outlive this, and its
 * connection is then closed so `app.close()` cannot hang on it.
 */
export const HTTP_DRAIN_GRACE_MS = 3_000;

const ROUTE_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'] as const;

export interface ServerDeps {
  logger: AppLogger;
  clock?: Clock;
  random?: RandomFn;
  loadLlm?: LlmLoader;
  feedDeps?: OrchestratorDeps['feedDeps'];
  /** Pre-built orchestrator (tests); otherwise one is created from the config. */
  orchestrator?: Orchestrator;
}

declare module 'fastify' {
  interface FastifyInstance {
    appConfig: AppConfig;
    orchestrator: Orchestrator;
    hub: Hub;
  }
}

interface ErrorShape {
  error: { code: string; message: string; issues?: readonly { path: string; message: string }[] };
}

function codeFor(status: number): string {
  switch (status) {
    case 400:
      return 'bad_request';
    case 404:
      return 'not_found';
    case 405:
      return 'method_not_allowed';
    case 413:
      return 'payload_too_large';
    case 415:
      return 'unsupported_media_type';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'internal_error' : 'error';
  }
}

function statusOf(error: unknown): number {
  if (error instanceof HttpError) return error.statusCode;
  const sc = (error as Partial<FastifyError>).statusCode;
  return typeof sc === 'number' && sc >= 400 && sc < 600 ? sc : 500;
}

/** Matches a request path against a registered route pattern (`:param` = one segment, `*` = rest). */
export function routeMatches(pattern: string, pathname: string): boolean {
  const p = pattern.split('/');
  const u = pathname.split('/');
  for (let i = 0; i < p.length; i += 1) {
    const seg = p[i] ?? '';
    if (seg === '*') return true;
    const actual = u[i];
    if (actual === undefined) return false;
    if (seg.startsWith(':')) {
      if (actual === '') return false;
      continue;
    }
    if (seg !== actual) return false;
  }
  return u.length === p.length;
}

export async function buildServer(config: AppConfig, deps: ServerDeps): Promise<FastifyInstance> {
  const logger = deps.logger;
  const clock = deps.clock ?? systemClock;
  const orchestrator =
    deps.orchestrator ??
    new Orchestrator(config, {
      logger,
      clock,
      random: deps.random,
      loadLlm: deps.loadLlm,
      feedDeps: deps.feedDeps,
    });

  // Typed as the base logger so the instance keeps Fastify's default generics for the route modules.
  const loggerInstance: FastifyBaseLogger = logger;
  const app = fastify({
    loggerInstance,
    trustProxy: config.trustProxy,
    bodyLimit: BODY_LIMIT_BYTES,
    // Requests are logged by the onResponse hook below (method/url/status only, SECURITY §3.9).
    logController: new LogController({ disableRequestLogging: true }),
    routerOptions: { ignoreTrailingSlash: false, caseSensitive: true },
  });
  // JSON only: a text/plain body is answered 415 instead of reaching a route as a string.
  app.removeContentTypeParser('text/plain');

  // ---- route table for 405 answers (wildcard routes such as the CORS preflight are not routes) ----
  const routes: { method: string; url: string }[] = [];
  app.addHook('onRoute', (route) => {
    if (route.url.includes('*')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) routes.push({ method, url: route.url });
  });

  // ---- security headers on every HTTP response (SECURITY §3.4) ----
  app.addHook('onSend', (request, reply, payload, done) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) reply.header(name, value);
    if (config.env !== 'dev') reply.header('strict-transport-security', HSTS_HEADER);
    done(null, payload);
  });

  app.addHook('onResponse', (request, reply, done) => {
    logger.debug(
      {
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        ms: Math.round(reply.elapsedTime),
      },
      'request',
    );
    done();
  });

  await app.register(fastifyCors, {
    origin: config.corsOrigin === '*' ? '*' : config.corsOrigin,
    methods: ['GET', 'PUT', 'POST', 'DELETE'],
    allowedHeaders: ['content-type', 'accept'],
    maxAge: 600,
  });

  // ---- errors: full detail server-side, `{ error: { code, message } }` to the client ----
  app.setErrorHandler((error: unknown, request, reply) => {
    const status = statusOf(error);
    const log = { method: request.method, url: request.url, statusCode: status, err: error };
    if (status >= 500) logger.error(log, 'request failed');
    else logger.warn(log, 'request rejected');
    let body: ErrorShape;
    if (error instanceof HttpError) {
      body = { error: { code: error.code, message: error.message } };
      if (error.issues !== undefined) body.error.issues = error.issues;
    } else if (status < 500) {
      const message = error instanceof Error ? error.message : 'request rejected';
      body = { error: { code: codeFor(status), message } };
    } else {
      body = { error: { code: codeFor(status), message: 'internal error' } };
    }
    void reply.code(status).type('application/json; charset=utf-8').send(body);
  });

  app.setNotFoundHandler((request, reply: FastifyReply) => {
    const pathname = request.url.split('?')[0] ?? '/';
    if (config.webDist !== null && isSpaPath(request)) return sendIndex(reply);
    const allowed = ROUTE_METHODS.filter((m) =>
      routes.some((r) => r.method === m && routeMatches(r.url, pathname)),
    );
    if (allowed.length > 0 && !allowed.includes(request.method as (typeof ROUTE_METHODS)[number])) {
      void reply.header('allow', allowed.join(', '));
      return reply.code(405).send({
        error: { code: 'method_not_allowed', message: `${request.method} is not allowed here` },
      } satisfies ErrorShape);
    }
    return reply
      .code(404)
      .send({ error: { code: 'not_found', message: 'route not found' } } satisfies ErrorShape);
  });

  const hub = await registerHub(app, {
    orchestrator,
    logger,
    clock,
    maxConnections: config.ws.maxConnections,
    maxConnectionsPerIp: config.ws.maxConnectionsPerIp,
  });
  registerRoutes(app, { config, orchestrator, hub, clock, logger });
  if (config.webDist !== null) await registerStatic(app, config.webDist);

  app.decorate('appConfig', config);
  app.decorate('orchestrator', orchestrator);
  app.decorate('hub', hub);

  app.addHook('onReady', async () => {
    await orchestrator.start();
  });
  // Shutdown order. `preClose` runs before the HTTP server starts closing, and that close waits for
  // every connection: an in-flight mining request or a WebSocket peer that ignores its close frame
  // would otherwise decide whether the state is ever stopped. So, after the hub has closed its
  // sockets (registerHub's preClose), the orchestrator stops here, and whatever still holds an
  // HTTP connection after the grace is cut off. `onClose` only cleans up (a server that never
  // listened has nothing to drain, and stop() is idempotent).
  let drainTimer: TimerHandle | null = null;
  app.addHook('preClose', async () => {
    drainTimer = clock.setTimeout(() => {
      drainTimer = null;
      logger.warn(
        { graceMs: HTTP_DRAIN_GRACE_MS },
        'http drain grace elapsed; closing connections',
      );
      app.server.closeAllConnections();
    }, HTTP_DRAIN_GRACE_MS);
    await orchestrator.stop();
  });
  app.addHook('onClose', async () => {
    if (drainTimer !== null) {
      clock.clearTimeout(drainTimer);
      drainTimer = null;
    }
    await orchestrator.stop();
  });
  return app;
}
