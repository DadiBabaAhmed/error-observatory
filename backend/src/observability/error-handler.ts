import type { ErrorRequestHandler } from 'express';
import { httpInfo } from './http-info.js';
import { wasLogged } from './logged-errors.js';
import type { Logger } from './logger.js';

/** Errors may carry an HTTP status (body-parser sets `status`, UpstreamError sets 502). */
function statusOf(error: unknown): number {
  const candidate = (error as { status?: unknown; statusCode?: unknown } | null) ?? {};
  const status = Number(candidate.status ?? candidate.statusCode);
  return Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
}

/**
 * P2-03: the last middleware. Records each failed request once, answers with a JSON body
 * that carries the request ID (never the stack), and replaces Express's default handler,
 * which would print the error to stderr and get it ingested a second time from stderr.log.
 */
export function errorHandler(logger: Logger): ErrorRequestHandler {
  return (error, req, res, _next) => {
    if (res.headersSent) {
      // Response already started (e.g. a handler finishing after the timeout answered).
      if (!res.locals.timedOut && !wasLogged(error)) {
        const http = httpInfo(req, res);
        logger.error(`Error after response started: ${http.method} ${http.path}`, { error, http });
      }
      if (!res.writableEnded) req.socket.destroy();
      return;
    }

    const status = statusOf(error);
    if (!wasLogged(error)) {
      const http = httpInfo(req, res, status);
      const log = status >= 500 ? logger.error : logger.warn;
      log(`${http.method} ${http.path} failed`, { error, http });
    }
    res.locals.errorLogged = true;

    const exposeMessage = status < 500 && (error as { expose?: unknown }).expose === true;
    res.status(status).json({
      error: exposeMessage ? (error as Error).message : status >= 500 ? 'Internal Server Error' : 'Bad Request',
      request_id: res.locals.requestId ?? null,
    });
  };
}
