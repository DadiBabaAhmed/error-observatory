import { performance } from 'node:perf_hooks';
import { markLogged } from './logged-errors.js';
import type { Logger } from './logger.js';
import { currentRequestContext } from './request-context.js';
import { REQUEST_ID_HEADER } from './request-id.middleware.js';

export type UpstreamFailure = 'Timeout' | 'NetworkError' | `HTTP ${number}`;

/** Thrown after the failure is logged; the error handler turns it into a 502 without logging again. */
export class UpstreamError extends Error {
  readonly status = 502;

  constructor(
    message: string,
    readonly upstream: string,
    readonly failure: UpstreamFailure,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export interface UpstreamClientOptions {
  name: string;
  baseUrl: string;
  logger: Logger;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface UpstreamClient {
  request(path: string, init?: RequestInit): Promise<Response>;
}

const UPSTREAM_NAME = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * P2-04, outgoing calls: one wrapper for every third-party HTTP API. It forwards X-Request-ID,
 * enforces a timeout, and records timeouts, network failures and 5xx as component
 * `upstream:<name>`. 4xx responses are returned to the caller: they are not upstream outages.
 */
export function createUpstreamClient(options: UpstreamClientOptions): UpstreamClient {
  const { name, baseUrl, logger, timeoutMs = 5000, fetchImpl = fetch } = options;
  if (!UPSTREAM_NAME.test(name)) throw new Error(`Invalid upstream name "${name}"`);
  const component = `upstream:${name}` as const;

  return {
    async request(path, init = {}) {
      const url = new URL(path, baseUrl);
      const method = (init.method ?? 'GET').toUpperCase();
      const headers = new Headers(init.headers);
      const requestId = currentRequestContext()?.requestId;
      if (requestId) headers.set(REQUEST_ID_HEADER, requestId);
      const startedAt = performance.now();

      const fail = (failure: UpstreamFailure, detail: string, status?: number, cause?: unknown): never => {
        logger.error(`Upstream ${name} failed: ${detail} (${method} ${url.pathname})`, {
          component,
          errorType: failure,
          error: cause,
          http: { method, path: url.pathname, status, duration_ms: Math.round(performance.now() - startedAt) },
          context: { upstream: name, host: url.host },
        });
        throw markLogged(new UpstreamError(`Upstream ${name} failed: ${detail}`, name, failure, { cause }));
      };

      let response: Response;
      try {
        response = await fetchImpl(url, { ...init, method, headers, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        const timedOut = error instanceof Error && error.name === 'TimeoutError';
        return timedOut
          ? fail('Timeout', `no response after ${timeoutMs} ms`, undefined, error)
          : fail('NetworkError', 'network error', undefined, error);
      }

      if (response.status >= 500) {
        await response.body?.cancel();
        return fail(`HTTP ${response.status}`, `HTTP ${response.status}`, response.status);
      }
      return response;
    },
  };
}
