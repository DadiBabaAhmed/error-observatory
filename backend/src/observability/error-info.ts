import { sanitize } from './sanitize.js';

export interface ErrorInfo {
  /** Class name, e.g. TypeError, DatabaseError, ConnectionError. */
  errorType: string;
  message: string;
  /** Stack including up to MAX_CAUSE_DEPTH `cause` errors, or null when nothing was thrown as an Error. */
  stack: string | null;
  /** Machine-readable code when the error has one: ECONNREFUSED, a SQLSTATE such as 23514, ... */
  code: string | null;
}

const MAX_CAUSE_DEPTH = 3;

/** Turns anything that can be thrown (Error or not) into the fields Contract A needs. */
export function describeError(thrown: unknown): ErrorInfo {
  if (thrown instanceof Error) {
    return {
      errorType: errorTypeOf(thrown),
      message: thrown.message,
      stack: stackWithCauses(thrown),
      code: codeOf(thrown),
    };
  }
  return { errorType: 'NonError', message: describeNonError(thrown), stack: null, code: null };
}

function errorTypeOf(error: Error): string {
  // The class is more reliable than `name`: pg's DatabaseError sets name to "error",
  // and subclasses that forget to set `name` would otherwise all report "Error".
  const className = error.constructor?.name;
  if (className && className !== 'Error') return className;
  return error.name || 'Error';
}

function codeOf(error: Error): string | null {
  const code: unknown = (error as { code?: unknown }).code;
  return typeof code === 'string' || typeof code === 'number' ? String(code) : null;
}

function stackWithCauses(error: Error): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; current instanceof Error && depth <= MAX_CAUSE_DEPTH; depth++) {
    const stack = current.stack ?? `${current.name}: ${current.message}`;
    parts.push(depth === 0 ? stack : `Caused by: ${stack}`);
    current = current.cause;
  }
  return parts.join('\n');
}

function describeNonError(thrown: unknown): string {
  if (typeof thrown === 'string') return thrown;
  return JSON.stringify(sanitize(thrown)) ?? String(thrown);
}
