import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { createApp } from '../src/app.js';
import type { QueryFn } from '../src/db.js';
import { createLogger } from '../src/observability/logger.js';
import { currentRequestContext } from '../src/observability/request-context.js';
import { createUpstreamClient } from '../src/observability/upstream-client.js';
import { validateContractA } from './support/contract-a.js';
import { listen, memorySink } from './support/http.js';

const REQUEST_TIMEOUT_MS = 200;

/** Same shape as pg's DatabaseError for "relation does not exist". */
class DatabaseError extends Error {
  code = '42P01';
  constructor(message: string) {
    super(message);
    this.name = 'error';
  }
}

/** pg's DatabaseError when an admin cancels the statement (pg_cancel_backend). */
class QueryCanceledError extends Error {
  code = '57014';
  constructor() {
    super('canceling statement due to user request');
    this.name = 'error';
  }
}

const fakeQuery: QueryFn = async (text) => {
  if (text.includes('pg_sleep')) {
    // Stuck statement: outlives the request timeout, then is cancelled from the admin dashboard.
    await sleep(REQUEST_TIMEOUT_MS + 400);
    throw new QueryCanceledError();
  }
  if (text.includes('missing_table_for_demo')) {
    throw new DatabaseError('relation "missing_table_for_demo" does not exist');
  }
  return { rows: [], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as never;
};

describe('app: error capture end to end over HTTP (P2-03, P2-04, P2-07)', () => {
  const memory = memorySink();
  const logger = createLogger({ component: 'api', sink: memory.sink, getScope: currentRequestContext });
  const upstreamSeen: Array<string | undefined> = [];
  let app: Awaited<ReturnType<typeof listen>>;
  let upstream: Awaited<ReturnType<typeof listen>>;

  before(async () => {
    // Mock third-party payments API: /500 fails, /slow never answers in time.
    const mock = express();
    mock.post('/500', (req, res) => {
      upstreamSeen.push(req.get('x-request-id'));
      res.status(500).json({ error: 'payments down' });
    });
    upstream = await listen(mock);

    const payments = createUpstreamClient({ name: 'payments', baseUrl: `${upstream.url}/`, logger, timeoutMs: 1000 });
    app = await listen(
      createApp({ logger, query: fakeQuery, payments, requestTimeoutMs: REQUEST_TIMEOUT_MS, enableDebugRoutes: true }),
    );
  });
  after(async () => {
    await app.close();
    await upstream.close();
  });

  async function call(path: string, init?: RequestInit) {
    memory.lines.length = 0;
    const response = await fetch(`${app.url}${path}`, init);
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    return { response, body, requestId: response.headers.get('x-request-id') };
  }

  function onlyRecord() {
    assert.equal(memory.lines.length, 1, `expected exactly one log line, got:\n${memory.lines.join('\n')}`);
    assert.deepEqual(validateContractA(memory.lines[0]!), []);
    return memory.records()[0]!;
  }

  it('/debug/boom: logs one error with the request id and hides the stack from the client', async () => {
    const { response, body, requestId } = await call('/debug/boom');
    assert.equal(response.status, 500);
    assert.deepEqual(body, { error: 'Internal Server Error', request_id: requestId });

    const record = onlyRecord();
    assert.equal(record.level, 'error');
    assert.equal(record.component, 'api');
    assert.equal(record.error_type, 'DemoFailureError');
    assert.equal(record.message, 'GET /debug/boom failed: Deliberate exception from /debug/boom');
    assert.equal(record.request_id, requestId);
    assert.equal(record.http.status, 500);
    assert.equal(record.http.path, '/debug/boom');
    assert.match(record.stack, /debug\.ts/);
  });

  it('/debug/sql-fail: database errors keep their SQLSTATE', async () => {
    const { response, requestId } = await call('/debug/sql-fail');
    assert.equal(response.status, 500);
    const record = onlyRecord();
    assert.equal(record.error_type, 'DatabaseError');
    assert.equal(record.context.error_code, '42P01');
    assert.equal(record.request_id, requestId);
  });

  it('/debug/timeout: answers 504 once and does not log the late handler again', async () => {
    const { response, body, requestId } = await call('/debug/timeout');
    assert.equal(response.status, 504);
    assert.equal(body?.request_id, requestId);
    await sleep(REQUEST_TIMEOUT_MS + 700); // let the slow handler finish

    const record = onlyRecord();
    assert.equal(record.error_type, 'Timeout');
    assert.equal(record.http.status, 504);
    assert.equal(record.request_id, requestId);
  });

  it('/debug/slow-query: 504 once; the late "query cancelled" from the admin is not logged a second time', async () => {
    const { response, body, requestId } = await call('/debug/slow-query');
    assert.equal(response.status, 504);
    assert.equal(body?.request_id, requestId);
    await sleep(REQUEST_TIMEOUT_MS + 900); // the stuck query gets cancelled and rejects after the 504

    const record = onlyRecord();
    assert.equal(record.error_type, 'Timeout');
    assert.equal(record.request_id, requestId);
  });

  it('/debug/upstream-500: logs component upstream:payments once, forwards the request id, answers 502', async () => {
    const { response, requestId } = await call('/debug/upstream-500');
    assert.equal(response.status, 502);
    assert.equal(upstreamSeen.at(-1), requestId, 'X-Request-ID must be forwarded to the third party');

    const record = onlyRecord();
    assert.equal(record.component, 'upstream:payments');
    assert.equal(record.error_type, 'HTTP 500');
    assert.equal(record.http.status, 500);
    assert.equal(record.http.path, '/500');
    assert.equal(record.context.upstream, 'payments');
    assert.equal(record.request_id, requestId);
  });

  it('client errors (malformed JSON) are warn, not error, and keep their message', async () => {
    const { response, body } = await call('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(response.status, 400);
    assert.equal(typeof body?.error, 'string');
    assert.equal(onlyRecord().level, 'warn');
  });

  it('successful requests write nothing', async () => {
    const { response } = await call('/healthz');
    assert.equal(response.status, 200);
    assert.equal(memory.lines.length, 0);
  });
});

describe('app: debug routes are off unless enabled', () => {
  it('returns 404 for /debug/* when disabled', async () => {
    const memory = memorySink();
    const logger = createLogger({ component: 'api', sink: memory.sink });
    const payments = createUpstreamClient({ name: 'payments', baseUrl: 'http://127.0.0.1:9/', logger });
    const server = await listen(
      createApp({ logger, query: fakeQuery, payments, requestTimeoutMs: 1000, enableDebugRoutes: false }),
    );
    const response = await fetch(`${server.url}/debug/boom`);
    await server.close();
    assert.equal(response.status, 404);
    assert.equal(memory.lines.length, 0);
  });
});
