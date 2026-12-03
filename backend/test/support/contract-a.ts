/**
 * Executable version of Contract A (docs/PLAN.md §3). Returns the list of violations for one line;
 * an empty list means the line is valid. Used by the tests and by scripts/check-app-log.ts.
 */
export const CONTRACT_A_KEYS = [
  'timestamp',
  'level',
  'component',
  'message',
  'error_type',
  'stack',
  'request_id',
  'session_id',
  'http',
  'context',
] as const;

const ISO_UTC_MILLIS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LEVELS = new Set(['warn', 'error', 'fatal']);
const COMPONENT = /^(?:api|worker|web|postgres|webserver|upstream:[a-z0-9][a-z0-9._-]*)$/;
// Lowercase on purpose: P3's ingestor extracts IDs from SQL comments with [0-9a-f-]{36}.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isPlainObject = (value: unknown) => typeof value === 'object' && value !== null && !Array.isArray(value);
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export function validateContractA(line: string): string[] {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return ['line is not valid JSON'];
  }
  if (!isPlainObject(record)) return ['line is not a JSON object'];
  const r = record as Record<string, unknown>;
  const problems: string[] = [];

  for (const key of CONTRACT_A_KEYS) if (!(key in r)) problems.push(`missing key "${key}"`);
  for (const key of Object.keys(r)) {
    if (!(CONTRACT_A_KEYS as readonly string[]).includes(key)) problems.push(`unexpected key "${key}"`);
  }

  if (typeof r.timestamp !== 'string' || !ISO_UTC_MILLIS.test(r.timestamp)) {
    problems.push('timestamp must be UTC ISO 8601 with milliseconds');
  }
  if (typeof r.level !== 'string' || !LEVELS.has(r.level)) problems.push('level must be warn, error or fatal');
  if (typeof r.component !== 'string' || !COMPONENT.test(r.component)) problems.push('invalid component');
  if (typeof r.message !== 'string' || r.message.length === 0) problems.push('message must be a non-empty string');
  else if (bytes(r.message) > 2048) problems.push('message exceeds 2 KB');
  if (r.error_type !== null && typeof r.error_type !== 'string') problems.push('error_type must be string|null');
  if (r.stack !== null && typeof r.stack !== 'string') problems.push('stack must be string|null');
  else if (typeof r.stack === 'string' && bytes(r.stack) > 8192) problems.push('stack exceeds 8 KB');
  if (r.request_id !== null && (typeof r.request_id !== 'string' || !UUID.test(r.request_id))) {
    problems.push('request_id must be a lowercase UUID or null');
  }
  if (r.session_id !== null && typeof r.session_id !== 'string') problems.push('session_id must be string|null');
  if (r.http !== null && !isPlainObject(r.http)) problems.push('http must be an object or null');
  if (r.context !== null && !isPlainObject(r.context)) problems.push('context must be an object or null');

  return problems;
}
