import { Router } from 'express';
import type { QueryFn } from '../db.js';

interface OrderRow {
  id: string;
  item: string;
  quantity: number;
  created_at: Date;
}

export function createOrdersRouter(query: QueryFn): Router {
  const router = Router();

  router.get('/', async (_req, res) => {
    const result = await query<OrderRow>(
      'SELECT id, item, quantity, created_at FROM orders ORDER BY id DESC LIMIT 50',
    );
    res.json(result.rows);
  });

  router.post('/', async (req, res) => {
    const { item, quantity } = (req.body ?? {}) as { item?: unknown; quantity?: unknown };
    if (typeof item !== 'string' || item.trim() === '' || !Number.isInteger(quantity)) {
      res.status(400).json({ error: 'item (non-empty string) and quantity (integer) are required' });
      return;
    }

    // quantity > 0 is enforced by the database CHECK constraint (orders_quantity_check),
    // which is what the end-to-end "failing INSERT" scenario relies on.
    const result = await query<OrderRow>(
      'INSERT INTO orders (item, quantity) VALUES ($1, $2) RETURNING id, item, quantity, created_at',
      [item.trim(), quantity],
    );
    res.status(201).json(result.rows[0]);
  });

  return router;
}
