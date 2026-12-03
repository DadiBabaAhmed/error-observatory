import express, { type Express } from 'express';
import { ordersRouter } from './routes/orders.js';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '100kb' }));

  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.use('/api/orders', ordersRouter);

  return app;
}
