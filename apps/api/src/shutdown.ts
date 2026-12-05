/**
 * Signal-driven shutdown of the process (used by main.ts; a function so the timeout path can be
 * tested with a fake clock and a fake `exit`).
 *
 * `app.close()` is the whole shutdown: its `preClose` hooks close the WebSocket hub and stop the
 * orchestrator before the HTTP server drains (server.ts), and both the sockets and the drain have
 * their own deadlines. The timeout here is the last resort for a close that still does not finish:
 * it stops the state itself (a no-op when `preClose` already did, a shared wait when it is still
 * running), waits a bounded time for that, and only then exits 1.
 */
import { systemClock, type Clock } from '@arb/feeds';
import type { AppLogger } from './logger.js';

export const SHUTDOWN_TIMEOUT_MS = 10_000;
/** How long the timeout path waits for the recorder and the pattern registry to flush. */
export const STATE_STOP_TIMEOUT_MS = 2_000;

export interface ShutdownTarget {
  close: () => Promise<unknown>;
  orchestrator: { stop: () => Promise<void> };
}

export interface ShutdownOptions {
  app: ShutdownTarget;
  logger: AppLogger;
  /** `process.exit` in production. */
  exit: (code: number) => void;
  clock?: Clock;
  timeoutMs?: number;
  stateTimeoutMs?: number;
}

/** Returns the signal handler; only the first signal starts a shutdown. */
export function createShutdown(options: ShutdownOptions): (signal: string) => void {
  const { app, logger } = options;
  const clock = options.clock ?? systemClock;
  const timeoutMs = options.timeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  const stateTimeoutMs = options.stateTimeoutMs ?? STATE_STOP_TIMEOUT_MS;
  let shuttingDown = false;
  let exiting = false;

  const exit = (code: number): void => {
    if (exiting) return;
    exiting = true;
    // The dev logger writes through a worker (pino-pretty): flush before exiting or lines are lost.
    logger.flush(() => {
      options.exit(code);
    });
  };

  /** Resolves true when the orchestrator stopped, false when it failed or took too long. */
  const stopState = (): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const timer = clock.setTimeout(() => {
        resolve(false);
      }, stateTimeoutMs);
      app.orchestrator.stop().then(
        () => {
          clock.clearTimeout(timer);
          resolve(true);
        },
        (error: unknown) => {
          clock.clearTimeout(timer);
          logger.error({ err: error }, 'orchestrator stop failed');
          resolve(false);
        },
      );
    });

  return (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const timer = clock.setTimeout(() => {
      void stopState().then((stateStopped) => {
        logger.error({ stateStopped }, 'shutdown timed out; exiting');
        exit(1);
      });
    }, timeoutMs);
    app.close().then(
      () => {
        clock.clearTimeout(timer);
        logger.info({}, 'shutdown complete');
        exit(0);
      },
      (error: unknown) => {
        clock.clearTimeout(timer);
        logger.error({ err: error }, 'shutdown failed');
        void stopState().then(() => {
          exit(1);
        });
      },
    );
  };
}
