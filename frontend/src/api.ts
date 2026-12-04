import { newRequestId } from './request-id';

export interface Order {
  id: string;
  item: string;
  quantity: number;
  created_at: string;
}

export class ApiError extends Error {
  override name = 'ApiError';

  constructor(
    message: string,
    /** HTTP status, or 0 when the request never got a response. */
    readonly status: number,
    /** The X-Request-ID that links this failure to the backend and database events. */
    readonly requestId: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** Called for server-side failures (5xx) and network errors. Wired to Faro in main.ts. */
export type FailureReporter = (error: ApiError) => void;

let reportFailure: FailureReporter = () => {};

export function setFailureReporter(reporter: FailureReporter): void {
  reportFailure = reporter;
}

/**
 * Contract B, browser side: every call carries its own X-Request-ID; when it fails, the ID the
 * server returned (it may replace an invalid one) is attached to the error sent to Faro.
 * Paths are relative so the app works both at / (Vite dev) and under /app/ (behind Caddy).
 */
export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const method = init.method ?? 'GET';
  const sentId = newRequestId();
  let response: Response;
  try {
    response = await fetch(path, {
      ...init,
      headers: { 'Content-Type': 'application/json', 'X-Request-ID': sentId, ...init.headers },
    });
  } catch (cause) {
    const error = new ApiError(`${method} ${path} failed: network error`, 0, sentId, { cause });
    reportFailure(error);
    throw error;
  }

  if (!response.ok) {
    const requestId = response.headers.get('X-Request-ID') ?? sentId;
    const error = new ApiError(`${method} ${path} failed with HTTP ${response.status}`, response.status, requestId);
    // 4xx are the user's input problems (shown in the UI); 5xx are incidents worth recording.
    if (response.status >= 500) reportFailure(error);
    throw error;
  }
  return (await response.json()) as T;
}

export function listOrders(): Promise<Order[]> {
  return request<Order[]>('api/orders');
}

export function createOrder(item: string, quantity: number): Promise<Order> {
  return request<Order>('api/orders', {
    method: 'POST',
    body: JSON.stringify({ item, quantity }),
  });
}

/** P2-07 fault-injection endpoints (404 unless the backend enables them). */
export type DebugScenario = 'boom' | 'sql-fail' | 'timeout' | 'slow-query' | 'upstream-500';

export function triggerDebug(scenario: DebugScenario): Promise<unknown> {
  return request(`debug/${scenario}`);
}
