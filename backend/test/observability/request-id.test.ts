import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { createLogger } from '../../src/observability/logger.js';
import { currentRequestContext, normalizeRequestId } from '../../src/observability/request-context.js';
import { requestIdMiddleware } from '../../src/observability/request-id.middleware.js';
import { listen, memorySink } from '../support/http.js';

interface WorkBody {
  tag: string;
  seen: string | null;
}
const body = async (response: Response) => (await response.json()) as WorkBody;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('normalizeRequestId', () => {
  it('accepts UUIDs (lowercased) and rejects everything else', () => {
    assert.equal(normalizeRequestId('7F3C1D9E-3B5A-4D1C-9A43-1D2F6C7E8A90'), '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90');
    assert.equal(normalizeRequestId('  7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90 '), '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90');
    for (const bad of [undefined, '', 'abc', '*/ DROP TABLE orders; /*', '7f3c1d9e3b5a4d1c9a431d2f6c7e8a90']) {
      assert.equal(normalizeRequestId(bad), undefined);
    }
  });
});

describe('request-id middleware (real HTTP server)', () => {
  const memory = memorySink();
  const logger = createLogger({ component: 'api', sink: memory.sink, getScope: currentRequestContext });
  let server: Awaited<ReturnType<typeof listen>>;

  before(async () => {
    const app = express();
    app.use(requestIdMiddleware());
    app.use(express.json());
    app.post('/work', async (req, res) => {
      // Random delay so concurrent requests interleave across awaits.
      await sleep(Math.random() * 20);
      logger.error(`work failed for ${req.body.tag}`);
      await sleep(Math.random() * 20);
      res.json({ tag: req.body.tag, seen: currentRequestContext()?.requestId ?? null });
    });
    server = await listen(app);
  });
  after(() => server.close());

  const post = (tag: string, headers: Record<string, string> = {}) =>
    fetch(`${server.url}/work`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ tag }),
    });

  it('reuses a valid incoming X-Request-ID', async () => {
    const id = '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90';
    const response = await post('supplied', { 'X-Request-ID': id });
    assert.equal(response.headers.get('x-request-id'), id);
    assert.equal((await body(response)).seen, id);
  });

  it('generates a UUID v4 when the header is missing or invalid', async () => {
    for (const headers of [{}, { 'X-Request-ID': 'not-a-uuid' }] as Record<string, string>[]) {
      const response = await post('generated', headers);
      const id = response.headers.get('x-request-id') ?? '';
      assert.match(id, UUID);
      assert.equal((await body(response)).seen, id);
    }
  });

  it('keeps 50 concurrent requests isolated, through the JSON body parser', async () => {
    memory.lines.length = 0;
    const responses = await Promise.all(Array.from({ length: 50 }, (_, i) => post(`req-${i}`)));
    const idByTag = new Map<string, string>();
    for (const response of responses) {
      const { tag, seen } = await body(response);
      const header = response.headers.get('x-request-id');
      assert.equal(seen, header, 'handler saw a different id than the header');
      idByTag.set(tag, header!);
    }

    assert.equal(new Set(idByTag.values()).size, 50, 'ids must be unique');
    assert.equal(memory.lines.length, 50);
    for (const record of memory.records()) {
      const tag = String(record.message).replace('work failed for ', '');
      assert.equal(record.request_id, idByTag.get(tag), `log line for ${tag} has the wrong request_id`);
    }
  });

  it('has no context outside a request', () => {
    assert.equal(currentRequestContext(), undefined);
  });
});
