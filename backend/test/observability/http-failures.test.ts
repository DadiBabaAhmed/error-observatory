import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import express from 'express';
import { httpFailureMiddleware } from '../../src/observability/http-failures.middleware.js';
import { createLogger } from '../../src/observability/logger.js';
import { currentRequestContext } from '../../src/observability/request-context.js';
import { requestIdMiddleware } from '../../src/observability/request-id.middleware.js';
import { createUpstreamClient, UpstreamError } from '../../src/observability/upstream-client.js';
import { validateContractA } from '../support/contract-a.js';
import { listen, memorySink } from '../support/http.js';

describe('httpFailureMiddleware', () => {
  it('records a 5xx returned without any exception', async () => {
    const memory = memorySink();
    const logger = createLogger({ component: 'api', sink: memory.sink, getScope: currentRequestContext });
    const app = express();
    app.use(requestIdMiddleware());
    app.use(httpFailureMiddleware(logger, { timeoutMs: 1000 }));
    app.get('/maintenance', (_req, res) => {
      res.status(503).json({ error: 'maintenance' });
    });
    const server = await listen(app);
    const response = await fetch(`${server.url}/maintenance?token=secret`);
    await server.close();

    assert.equal(response.status, 503);
    assert.equal(memory.lines.length, 1);
    assert.deepEqual(validateContractA(memory.lines[0]!), []);
    const record = memory.records()[0]!;
    assert.equal(record.error_type, 'HTTP 503');
    assert.equal(record.http.path, '/maintenance', 'query string must not be logged');
    assert.equal(record.request_id, response.headers.get('x-request-id'));
    assert.equal(typeof record.http.duration_ms, 'number');
  });
});

describe('upstream client failures', () => {
  async function failureOf(fetchImpl: typeof fetch, timeoutMs = 1000) {
    const memory = memorySink();
    const logger = createLogger({ component: 'api', sink: memory.sink });
    const client = createUpstreamClient({ name: 'payments', baseUrl: 'http://payments.test/', logger, timeoutMs, fetchImpl });
    const error = await client.request('charge', { method: 'POST' }).catch((e: unknown) => e);
    assert.ok(error instanceof UpstreamError);
    assert.equal(memory.lines.length, 1);
    assert.deepEqual(validateContractA(memory.lines[0]!), []);
    return { error, record: memory.records()[0]! };
  }

  it('timeout -> error_type Timeout', async () => {
    // AbortSignal.timeout does not keep the event loop alive (a real socket would), so hold it open.
    const neverAnswers: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const keepAlive = setTimeout(() => {}, 5000);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(keepAlive);
          reject(init.signal!.reason);
        });
      });
    const { error, record } = await failureOf(neverAnswers, 50);
    assert.equal(error.failure, 'Timeout');
    assert.equal(record.component, 'upstream:payments');
    assert.equal(record.error_type, 'Timeout');
  });

  it('network failure -> error_type NetworkError', async () => {
    const refused: typeof fetch = async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    };
    const { record } = await failureOf(refused);
    assert.equal(record.error_type, 'NetworkError');
    assert.match(record.stack, /Caused by: Error: connect ECONNREFUSED/);
  });

  it('4xx is returned to the caller, not logged as an outage', async () => {
    const memory = memorySink();
    const logger = createLogger({ component: 'api', sink: memory.sink });
    const notFound: typeof fetch = async () => new Response('{}', { status: 404 });
    const client = createUpstreamClient({ name: 'payments', baseUrl: 'http://payments.test/', logger, fetchImpl: notFound });
    assert.equal((await client.request('x')).status, 404);
    assert.equal(memory.lines.length, 0);
  });

  it('rejects upstream names that would break the component contract', () => {
    const logger = createLogger({ component: 'api', sink: () => {} });
    assert.throws(() => createUpstreamClient({ name: 'Payments API', baseUrl: 'http://x/', logger }));
  });
});
