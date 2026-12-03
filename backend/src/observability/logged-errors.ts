/**
 * Remembers errors that were already written to the log, so the error handler that
 * receives them later does not record the same failure twice.
 */
const logged = new WeakSet<object>();

export function markLogged<T>(error: T): T {
  if (typeof error === 'object' && error !== null) logged.add(error);
  return error;
}

export function wasLogged(error: unknown): boolean {
  return typeof error === 'object' && error !== null && logged.has(error);
}
