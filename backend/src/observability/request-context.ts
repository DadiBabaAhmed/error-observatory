import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-request identifiers, visible to every function called while handling that request. */
export interface RequestContext {
  requestId: string;
  sessionId?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

// Lowercase only after normalization: P3 extracts IDs from SQL comments with [0-9a-f-]{36}.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

export function currentRequestContext(): RequestContext | undefined {
  return storage.getStore();
}

/**
 * Accepts a client-supplied ID only if it is a UUID, returned lowercase.
 * Anything else is rejected, so a header can never inject text into logs or SQL comments.
 */
export function normalizeRequestId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return UUID.test(trimmed) ? trimmed.toLowerCase() : undefined;
}
