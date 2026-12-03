import type { Logger } from './logger.js';

export interface ProcessHandlerOptions {
  logger: Logger;
  /** Stops the server and closes resources, then exits with `exitCode`. */
  shutdown: (exitCode: number) => void;
  processRef?: NodeJS.Process;
}

/**
 * P2-03: last-chance handlers. After an uncaught exception or unhandled rejection the process
 * state is unknown, so we record a `fatal` line (written synchronously) and exit with code 1;
 * the container restart policy brings a clean process back. SIGTERM/SIGINT stop gracefully.
 */
export function installProcessHandlers({ logger, shutdown, processRef = process }: ProcessHandlerOptions): void {
  let stopping = false;
  const stopOnce = (exitCode: number) => {
    if (stopping) return;
    stopping = true;
    shutdown(exitCode);
  };

  processRef.on('uncaughtException', (error, origin) => {
    logger.fatal(`Process crashed (${origin})`, { error });
    stopOnce(1);
  });
  processRef.on('unhandledRejection', (reason) => {
    logger.fatal('Process crashed (unhandledRejection)', { error: reason });
    stopOnce(1);
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    processRef.on(signal, () => stopOnce(0));
  }
}
