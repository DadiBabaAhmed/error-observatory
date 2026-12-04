export const REDACTED = '[REDACTED]';

/** Contract A hygiene rule: any key matching this has its value replaced, whatever the value is. */
export const SENSITIVE_KEY = /pass|token|secret|authorization|cookie|key/i;

const TRUNCATION_MARKER = '...[truncated]';
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 50;
const MAX_NESTED_STRING_BYTES = 2048;

/**
 * Free-text secrets that key-based redaction cannot see (they live inside messages and stacks).
 * Order matters: "Authorization: Bearer x" must lose the token before the key=value rule runs.
 */
const SECRET_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  // postgres://user:password@host -> postgres://user:[REDACTED]@host
  [/(\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/gi, `$1${REDACTED}@`],
  // Bearer abc.def / Basic dXNlcjpwYXNz
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/g, `$1 ${REDACTED}`],
  // password=hunter2, "api_key": "abc", token: abc
  [
    /([\w-]*(?:pass|token|secret|authorization|cookie|key)[\w-]*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&"'}]+)/gi,
    `$1${REDACTED}`,
  ],
];

export function scrubSecrets(text: string): string {
  return SECRET_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/**
 * Limits `text` to `maxBytes` UTF-8 bytes (the contract's "2 KB" / "8 KB" are bytes, not characters)
 * without cutting a multi-byte character in half.
 */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;

  const marker = maxBytes > TRUNCATION_MARKER.length ? TRUNCATION_MARKER : '';
  const bytes = Buffer.from(text, 'utf8');
  let end = maxBytes - marker.length;
  // bytes[end] is the first byte we drop. If it is a continuation byte (10xxxxxx),
  // the character it belongs to started before `end`, so step back to that character's start.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString('utf8') + marker;
}

export function scrubAndTruncate(text: string, maxBytes: number): string {
  return truncateUtf8(scrubSecrets(text), maxBytes);
}

/**
 * Returns a JSON-safe deep copy of `value` with sensitive keys redacted, secrets scrubbed from
 * strings, and size bounded. Never mutates the input and never throws on cycles or BigInt.
 */
export function sanitize(value: unknown): unknown {
  return sanitizeValue(value, 0, new WeakSet<object>());
}

function sanitizeValue(value: unknown, depth: number, ancestors: WeakSet<object>): unknown {
  switch (typeof value) {
    case 'string':
      return scrubAndTruncate(value, MAX_NESTED_STRING_BYTES);
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'boolean':
    case 'undefined':
      return value;
    case 'bigint':
    case 'symbol':
      return value.toString();
    case 'function':
      return '[Function]';
  }
  if (value === null) return null;

  const object = value as object;
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? 'Invalid Date' : object.toISOString();
  if (object instanceof Error) {
    return { name: object.name, message: scrubAndTruncate(object.message, MAX_NESTED_STRING_BYTES) };
  }
  if (Buffer.isBuffer(object)) return `[Buffer ${object.length} bytes]`;
  if (ancestors.has(object)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[MaxDepth]';

  ancestors.add(object);
  try {
    if (Array.isArray(object)) return sanitizeArray(object, depth, ancestors);
    const copy: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(object)) {
      copy[key] = SENSITIVE_KEY.test(key) ? REDACTED : sanitizeValue(child, depth + 1, ancestors);
    }
    return copy;
  } finally {
    // Only ancestors on the current path count as cycles; the same object reached twice
    // through different keys is legitimate and gets serialized twice.
    ancestors.delete(object);
  }
}

function sanitizeArray(items: unknown[], depth: number, ancestors: WeakSet<object>): unknown[] {
  const copy = items.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1, ancestors));
  if (items.length > MAX_ARRAY_ITEMS) copy.push(`[+${items.length - MAX_ARRAY_ITEMS} more items]`);
  return copy;
}
