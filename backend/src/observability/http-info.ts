import { performance } from 'node:perf_hooks';
import type { Request, Response } from 'express';
import type { HttpInfo } from './logger.js';

/** Marks the request start; read back by httpInfo() for duration_ms. */
export function markRequestStart(res: Response): void {
  res.locals.startedAt = performance.now();
}

/**
 * HTTP fields for Contract A. The path never includes the query string:
 * query parameters can carry tokens and would make the path high-cardinality.
 */
export function httpInfo(req: Request, res: Response, status = res.statusCode): HttpInfo {
  const startedAt = typeof res.locals.startedAt === 'number' ? res.locals.startedAt : performance.now();
  return {
    method: req.method,
    path: req.originalUrl.split('?')[0] ?? req.originalUrl,
    status,
    duration_ms: Math.round(performance.now() - startedAt),
  };
}
