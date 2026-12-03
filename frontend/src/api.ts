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
    readonly status: number,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init.headers },
  });
  if (!response.ok) {
    const method = init.method ?? 'GET';
    throw new ApiError(`${method} ${path} failed with HTTP ${response.status}`, response.status);
  }
  return (await response.json()) as T;
}

export function listOrders(): Promise<Order[]> {
  return request<Order[]>('/api/orders');
}

export function createOrder(item: string, quantity: number): Promise<Order> {
  return request<Order>('/api/orders', {
    method: 'POST',
    body: JSON.stringify({ item, quantity }),
  });
}
