/**
 * Process entry point: .env files (cwd, then the workspace root) → config → logger → server →
 * listen; SIGTERM/SIGINT stop the runtimes, close every socket and exit. Invalid configuration fails
 * fast with the aggregated message.
 */
import { ConfigError, bootSummary, loadConfig } from './config.js';
import { loadEnvFiles, type EnvFileLabel } from './envFiles.js';
import { createLogger } from './logger.js';
import { buildServer } from './server.js';
import { createShutdown } from './shutdown.js';

let config;
let envFiles: EnvFileLabel[];
try {
  envFiles = loadEnvFiles();
  config = loadConfig(process.env);
} catch (error) {
  console.error(error instanceof ConfigError ? error.message : String(error));
  process.exit(1);
}

const logger = createLogger(config);
logger.info(bootSummary(config, envFiles), 'api starting');

const app = await buildServer(config, { logger });

const shutdown = createShutdown({
  app,
  logger,
  exit: (code) => {
    process.exit(code);
  },
});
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
  logger.info({ port: config.port, host: config.host }, 'api listening');
} catch (error) {
  logger.error({ err: error }, 'listen failed');
  process.exit(1);
}
