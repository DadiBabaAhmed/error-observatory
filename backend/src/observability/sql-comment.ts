import pg from 'pg';
import { currentRequestContext, normalizeRequestId } from './request-context.js';

/** Contract B item 3: `/* request_id=<uuid> *\/ SELECT ...`. Only a validated UUID is ever inserted. */
export function withRequestIdComment(text: string, requestId: string | undefined): string {
  const id = normalizeRequestId(requestId);
  return id ? `/* request_id=${id} */ ${text}` : text;
}

function annotate(config: unknown): unknown {
  const requestId = currentRequestContext()?.requestId;
  if (!requestId) return config;
  if (typeof config === 'string') return withRequestIdComment(config, requestId);

  const query = config as { text?: unknown; name?: unknown; submit?: unknown } | null;
  // Left unchanged on purpose:
  // - named prepared statements: a per-request comment changes the text, and pg refuses
  //   to reuse a statement name with different text;
  // - submittables (pg-cursor, pg-query-stream) build their own protocol messages.
  if (!query || typeof query.text !== 'string' || query.name || typeof query.submit === 'function') return config;
  return { ...query, text: withRequestIdComment(query.text, requestId) };
}

/**
 * pg Client that prefixes every query with the current request ID. Installed through the
 * Pool's `Client` option, so it covers pool.query(), pool.connect() + client.query() and
 * transactions alike. Parameters stay in `values` and are never written into the SQL text.
 */
export class CorrelatedClient extends pg.Client {
  // Single loose signature: pg declares many overloads and we forward all of them unchanged.
  override query(config: any, values?: any, callback?: any): any {
    return super.query(annotate(config) as any, values, callback);
  }
}
