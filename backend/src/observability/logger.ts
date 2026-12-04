import { describeError, type ErrorInfo } from './error-info.js';
import { sanitize, scrubAndTruncate } from './sanitize.js';

export type LogLevel = 'warn' | 'error' | 'fatal';
export type Component = 'api' | 'worker' | 'web' | 'postgres' | 'webserver' | `upstream:${string}`;

const COMPONENT_PATTERN = /^(?:api|worker|web|postgres|webserver|upstream:[a-z0-9][a-z0-9._-]*)$/;

export function isComponent(value: string): value is Component {
  return COMPONENT_PATTERN.test(value);
}

export const MAX_MESSAGE_BYTES = 2 * 1024;
export const MAX_STACK_BYTES = 8 * 1024;

export interface HttpInfo {
  method?: string;
  path?: string;
  status?: number;
  duration_ms?: number;
}

/** One line of Contract A (docs/PLAN.md §3). Property order here is the key order in the file. */
export interface LogRecord {
  timestamp: string;
  level: LogLevel;
  component: Component;
  message: string;
  error_type: string | null;
  stack: string | null;
  request_id: string | null;
  session_id: string | null;
  http: Record<string, unknown> | null;
  context: Record<string, unknown> | null;
}

export interface LogFields {
  /** Anything that was thrown. Supplies error_type, stack and the end of the message. */
  error?: unknown;
  /** Overrides the logger's default component, e.g. `upstream:payments`. */
  component?: Component;
  /** Overrides the type derived from `error`, e.g. "Timeout" or "HTTP 503". */
  errorType?: string;
  http?: HttpInfo;
  context?: Record<string, unknown>;
  /** Override the ambient request scope (rarely needed). */
  requestId?: string;
  sessionId?: string;
}

/** Request-scoped identifiers, provided by the request context (AsyncLocalStorage). */
export interface RequestScope {
  requestId?: string;
  sessionId?: string;
}

export type LogSink = (line: string) => void;

export interface LoggerOptions {
  component: Component;
  sink: LogSink;
  getScope?: () => RequestScope | undefined;
  now?: () => Date;
}

export interface Logger {
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  fatal(message: string, fields?: LogFields): void;
}

export function createLogger(options: LoggerOptions): Logger {
  const { component, sink, getScope = () => undefined, now = () => new Date() } = options;

  function write(level: LogLevel, message: string, fields: LogFields = {}): void {
    const base = { level, defaultComponent: component, timestamp: now() };
    let line: string;
    try {
      line = JSON.stringify(buildRecord({ ...base, message, fields, scope: getScope() }));
    } catch (failure) {
      // A logger is called from error paths, so it must never throw into them.
      // Keep the event and say why its details are missing.
      const reason = failure instanceof Error ? failure.message : String(failure);
      const fallback = { component: fields.component };
      line = JSON.stringify(
        buildRecord({ ...base, message: `${message} [log fields dropped: ${reason}]`, fields: fallback, scope: undefined }),
      );
    }
    sink(line);
  }

  return {
    warn: (message, fields) => write('warn', message, fields),
    error: (message, fields) => write('error', message, fields),
    fatal: (message, fields) => write('fatal', message, fields),
  };
}

interface RecordInput {
  level: LogLevel;
  defaultComponent: Component;
  timestamp: Date;
  message: string;
  fields: LogFields;
  scope: RequestScope | undefined;
}

function buildRecord({ level, defaultComponent, timestamp, message, fields, scope }: RecordInput): LogRecord {
  const errorInfo = fields.error === undefined ? undefined : describeError(fields.error);

  return {
    timestamp: timestamp.toISOString(),
    level,
    component: fields.component ?? defaultComponent,
    message: scrubAndTruncate(composeMessage(message, errorInfo), MAX_MESSAGE_BYTES),
    error_type: fields.errorType ?? errorInfo?.errorType ?? null,
    stack: errorInfo?.stack ? scrubAndTruncate(errorInfo.stack, MAX_STACK_BYTES) : null,
    request_id: fields.requestId ?? scope?.requestId ?? null,
    session_id: fields.sessionId ?? scope?.sessionId ?? null,
    http: fields.http ? sanitizeObject({ ...fields.http }) : null,
    context: buildContext(fields.context, errorInfo),
  };
}

/** "Failed to create order" + ConnectionError("connection refused") -> "Failed to create order: connection refused" */
function composeMessage(message: string, errorInfo: ErrorInfo | undefined): string {
  const text = message.trim();
  const detail = errorInfo?.message.trim();
  if (!detail) return text || '(no message)';
  if (!text) return detail;
  return text.includes(detail) ? text : `${text}: ${detail}`;
}

function buildContext(context: Record<string, unknown> | undefined, errorInfo: ErrorInfo | undefined) {
  const errorCode = errorInfo?.code;
  if (!context && !errorCode) return null;
  return sanitizeObject(errorCode ? { error_code: errorCode, ...context } : { ...context });
}

function sanitizeObject(value: Record<string, unknown>): Record<string, unknown> {
  return sanitize(value) as Record<string, unknown>;
}
