import express, { type Express } from 'express';
import type { QueryFn } from './db.js';
import { errorHandler } from './observability/error-handler.js';
import { httpFailureMiddleware } from './observability/http-failures.middleware.js';
import type { Logger } from './observability/logger.js';
import { requestIdMiddleware } from './observability/request-id.middleware.js';
import type { UpstreamClient } from './observability/upstream-client.js';
import { createDebugRouter } from './routes/debug.js';
import { createOrdersRouter } from './routes/orders.js';

export interface AppDependencies {
  logger: Logger;
  query: QueryFn;
  payments: UpstreamClient;
  requestTimeoutMs: number;
  enableDebugRoutes: boolean;
  /** Built frontend to serve (production image); omitted in development, where Vite serves it. */
  staticDir?: string;
}

export function createApp(deps: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback, uniquelocal'); // behind Caddy

  // Order matters: the request ID must exist before anything can log,
  // and the error handler must be the very last middleware.
  app.use(requestIdMiddleware());
  app.use(httpFailureMiddleware(deps.logger, { timeoutMs: deps.requestTimeoutMs }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.use('/api/orders', createOrdersRouter(deps.query));
  if (deps.enableDebugRoutes) app.use('/debug', createDebugRouter(deps));
  if (deps.staticDir) app.use(express.static(deps.staticDir));

  app.use(errorHandler(deps.logger));
  return app;
}
