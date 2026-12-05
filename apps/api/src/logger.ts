/**
 * pino logger with the redaction paths of docs/SECURITY.md §3.9. Pretty output (pino-pretty, a dev
 * dependency) is used in dev only, and only where it is installed; beta/prod emit JSON lines for
 * CloudWatch.
 */
// Namespace import: the esbuild bundle's banner already declares a top-level `createRequire`.
import * as nodeModule from 'node:module';
import { pino, type DestinationStream, type Logger } from 'pino';
import type { AppConfig, LogLevel } from './config.js';

export type AppLogger = Logger;

export const REDACT_CENSOR = '[redacted]';

/** Keys that must never reach a log line, at any nesting level pino supports (`*` = one level). */
export const REDACT_PATHS: readonly string[] = [
  'req.headers.authorization',
  'req.headers.cookie',
  'headers.authorization',
  'headers.cookie',
  'apiKey',
  'api_key',
  'ANTHROPIC_API_KEY',
  'JUPITER_API_KEY',
  'password',
  'secret',
  'token',
  '*.apiKey',
  '*.api_key',
  '*.ANTHROPIC_API_KEY',
  '*.JUPITER_API_KEY',
  '*.password',
  '*.secret',
  '*.token',
  '*.headers.authorization',
  '*.headers.cookie',
];

export interface LoggerOptions {
  level?: LogLevel;
  /** Defaults to true in dev. Ignored when a destination is given. */
  pretty?: boolean;
  /** Test hook: write JSON lines here instead of stdout. */
  destination?: DestinationStream;
  /** Test hook: how the pretty transport is located (defaults to Node resolution from this file). */
  resolveTransport?: (id: string) => string;
}

const PRETTY_TRANSPORT = 'pino-pretty';

/**
 * pino-pretty is a devDependency, so the Docker image (`pnpm deploy --prod`) does not contain it.
 * Asking pino for a missing transport throws at boot, which made `APP_ENV=dev` (the compose
 * default) crash in the container; without it the logger writes JSON lines instead.
 */
export function prettyTransportAvailable(
  resolve: (id: string) => string = nodeModule.createRequire(import.meta.url).resolve,
): boolean {
  try {
    resolve(PRETTY_TRANSPORT);
    return true;
  } catch {
    return false;
  }
}

interface RequestLike {
  method?: string;
  url?: string;
  ip?: string;
}

interface ResponseLike {
  statusCode?: number;
}

export function createLogger(
  config: Pick<AppConfig, 'env' | 'logLevel'>,
  options: LoggerOptions = {},
): AppLogger {
  const level = options.level ?? config.logLevel;
  const pretty =
    options.destination === undefined &&
    (options.pretty ?? config.env === 'dev') &&
    prettyTransportAvailable(options.resolveTransport);
  const base = {
    level,
    redact: { paths: [...REDACT_PATHS], censor: REDACT_CENSOR },
    base: { env: config.env },
    serializers: {
      err: pino.stdSerializers.err,
      // Requests are logged by method/url/ip only: never headers or bodies (SECURITY §3.4, §3.9).
      req: (req: RequestLike) => ({ method: req.method, url: req.url, ip: req.ip }),
      res: (res: ResponseLike) => ({ statusCode: res.statusCode }),
    },
  };
  if (options.destination !== undefined) return pino(base, options.destination);
  if (pretty) {
    return pino({
      ...base,
      transport: {
        target: PRETTY_TRANSPORT,
        options: { colorize: true, translateTime: 'SYS:HH:MM:ss.l', ignore: 'pid,hostname,env' },
      },
    });
  }
  return pino(base);
}

/** A logger that discards everything (tests). */
export function silentLogger(): AppLogger {
  return pino({ level: 'silent' });
}
