import type { Server } from 'node:http';
import { createApp } from './app.js';
import { config } from './config.js';
import { pool, query } from './db.js';
import { logger } from './observability/index.js';
import { installProcessHandlers } from './observability/process-handlers.js';
import { createUpstreamClient } from './observability/upstream-client.js';

// Anything thrown before this line (bad config, unwritable LOG_FILE) never reaches the logger:
// it goes to stderr, which the container redirects to /var/log/app/stderr.log.
const SHUTDOWN_GRACE_MS = 5000;
let server: Server | undefined;

function shutdown(exitCode: number): void {
  setTimeout(() => process.exit(exitCode), SHUTDOWN_GRACE_MS).unref();
  const closePool = () => void pool.end().finally(() => process.exit(exitCode));
  if (!server?.listening) return closePool();
  server.close(closePool);
  server.closeIdleConnections();
}

installProcessHandlers({ logger, shutdown });

const payments = createUpstreamClient({
  name: 'payments',
  baseUrl: config.paymentsUrl,
  timeoutMs: config.upstreamTimeoutMs,
  logger,
});

const app = createApp({
  logger,
  query,
  payments,
  requestTimeoutMs: config.requestTimeoutMs,
  enableDebugRoutes: config.enableDebugRoutes,
  staticDir: config.staticDir,
});

server = app.listen(config.port, (error?: Error) => {
  if (error) throw error;
  const debug = config.enableDebugRoutes ? 'debug routes ON' : 'debug routes off';
  console.log(`API listening on port ${config.port} (${config.nodeEnv}, ${debug})`);
});
