import { randomUUID } from 'node:crypto';
import type { RequestHandler } from 'express';
import { normalizeRequestId, runWithRequestContext } from './request-context.js';

export const REQUEST_ID_HEADER = 'X-Request-ID';

/**
 * Contract B items 1–2: reuse a valid incoming X-Request-ID or create one, return it in the
 * response header, and run the rest of the request inside its AsyncLocalStorage context.
 */
export function requestIdMiddleware(): RequestHandler {
  return (req, res, next) => {
    const requestId = normalizeRequestId(req.get(REQUEST_ID_HEADER)) ?? randomUUID();
    res.setHeader(REQUEST_ID_HEADER, requestId);
    res.locals.requestId = requestId;
    runWithRequestContext({ requestId }, next);
  };
}
