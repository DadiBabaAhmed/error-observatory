import type { RequestHandler } from 'express';
import { httpInfo, markRequestStart } from './http-info.js';
import type { Logger } from './logger.js';

export interface HttpFailureOptions {
  /** Requests still unanswered after this many ms get a 504 and an error line. */
  timeoutMs: number;
}

/**
 * P2-04, our own API: records every 5xx and every request that exceeds `timeoutMs`.
 * A 5xx already recorded by the error handler (res.locals.errorLogged) is not recorded again.
 */
export function httpFailureMiddleware(logger: Logger, { timeoutMs }: HttpFailureOptions): RequestHandler {
  return (req, res, next) => {
    markRequestStart(res);

    const timer = setTimeout(() => {
      if (res.headersSent) return;
      res.locals.timedOut = true;
      res.locals.errorLogged = true;
      const http = httpInfo(req, res, 504);
      logger.error(`Request timed out after ${timeoutMs} ms: ${http.method} ${http.path}`, {
        errorType: 'Timeout',
        http,
      });
      res.status(504).json({ error: 'Gateway Timeout', request_id: res.locals.requestId ?? null });
    }, timeoutMs);
    timer.unref();

    res.on('close', () => clearTimeout(timer));
    res.on('finish', () => {
      clearTimeout(timer);
      if (res.statusCode < 500 || res.locals.errorLogged) return;
      const http = httpInfo(req, res);
      logger.error(`HTTP ${http.status} returned by ${http.method} ${http.path}`, {
        errorType: `HTTP ${http.status}`,
        http,
      });
    });

    next();
  };
}
