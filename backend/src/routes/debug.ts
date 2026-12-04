import { setTimeout as sleep } from 'node:timers/promises';
import { Router } from 'express';
import type { QueryFn } from '../db.js';
import type { UpstreamClient } from '../observability/upstream-client.js';

export interface DebugRouterDeps {
  query: QueryFn;
  payments: UpstreamClient;
  requestTimeoutMs: number;
}

export class DemoFailureError extends Error {}

/**
 * P2-07 fault injection. Mounted under /debug only when ENABLE_DEBUG_ROUTES=true.
 * Each route produces one predictable error so P1, P3 and P4 can test against real events.
 */
export function createDebugRouter({ query, payments, requestTimeoutMs }: DebugRouterDeps): Router {
  const router = Router();

  // Code runtime error -> error handler -> component=api, error_type=DemoFailureError
  router.get('/boom', () => {
    throw new DemoFailureError('Deliberate exception from /debug/boom');
  });

  // Failing SQL -> app error (DatabaseError, 42P01) + PostgreSQL jsonlog line with the request_id comment
  router.get('/sql-fail', async (_req, res) => {
    await query('SELECT id FROM missing_table_for_demo');
    res.json({ unreachable: true });
  });

  // Our API too slow -> timeout middleware answers 504 and logs error_type=Timeout
  router.get('/timeout', async (_req, res) => {
    await sleep(requestTimeoutMs + 500);
    if (!res.headersSent) res.json({ unreachable: true });
  });

  // Stuck SQL query: pg_sleep keeps the statement running in PostgreSQL long after our API gave up
  // (the timeout middleware answers 504 after REQUEST_TIMEOUT_MS, the query keeps running). This is
  // the case the dashboard's "Cancel query" button exists for: it finds the backend by the
  // `/* request_id=<uuid> */` comment and cancels it. Capped at 60 s so a forgotten one ends itself.
  router.get('/slow-query', async (_req, res) => {
    await query('SELECT pg_sleep(60)');
    if (!res.headersSent) res.json({ unreachable: true });
  });

  // Third-party API failure -> component=upstream:payments, error_type="HTTP 500", our API answers 502
  router.get('/upstream-500', async (_req, res) => {
    await payments.request('500', { method: 'POST' });
    res.json({ unreachable: true });
  });

  // Stand-in for the external payments API. It plays a third party, so its own 5xx is not
  // one of our API's errors and is not logged as one.
  router.all('/mock-upstream/:status', (req, res) => {
    const status = Number(req.params.status);
    res.locals.errorLogged = true;
    res.status(status >= 200 && status <= 599 ? status : 500).json({ mock: 'payments', status });
  });

  return router;
}
