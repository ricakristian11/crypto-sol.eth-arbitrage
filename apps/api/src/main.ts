/**
 * Process entry point: dotenv (quiet) → config → logger → server → listen; SIGTERM/SIGINT stop the
 * runtimes, close every socket and exit. Invalid configuration fails fast with the aggregated message.
 */
import { config as loadDotenv } from 'dotenv';
import { ConfigError, bootSummary, loadConfig } from './config.js';
import { createLogger } from './logger.js';
import { buildServer } from './server.js';

loadDotenv({ quiet: true });

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : String(error));
  process.exit(1);
}

const logger = createLogger(config);
logger.info(bootSummary(config), 'api starting');

const app = await buildServer(config, { logger });

const SHUTDOWN_TIMEOUT_MS = 10_000;
let shuttingDown = false;
const shutdown = (signal: string): void => {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const timer = setTimeout(() => {
    logger.error({}, 'shutdown timed out; exiting');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS);
  timer.unref();
  const exit = (code: number): void => {
    // The dev logger writes through a worker (pino-pretty): flush before exiting or lines are lost.
    logger.flush(() => {
      process.exit(code);
    });
  };
  app
    .close()
    .then(() => {
      logger.info({}, 'shutdown complete');
      exit(0);
    })
    .catch((error: unknown) => {
      logger.error({ err: error }, 'shutdown failed');
      exit(1);
    });
};
process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  shutdown('SIGINT');
});
process.on('unhandledRejection', (reason: unknown) => {
  logger.error({ err: reason }, 'unhandled rejection');
});

try {
  await app.listen({ port: config.port, host: config.host });
  logger.info({ port: config.port, host: config.host, env: config.env }, 'api listening');
} catch (error) {
  logger.error({ err: error }, 'listen failed');
  process.exit(1);
}
