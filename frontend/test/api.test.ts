import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ApiError, request, setFailureReporter } from '../src/api.js';
import { newRequestId } from '../src/request-id.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  setFailureReporter(() => {});
});

function stubFetch(respond: (headers: Headers) => Response | Promise<Response>) {
  const sent: Headers[] = [];
  globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    sent.push(headers);
    return respond(headers);
  }) as typeof fetch;
  return sent;
}

function captureReports() {
  const reports: ApiError[] = [];
  setFailureReporter((error) => reports.push(error));
  return reports;
}

describe('newRequestId', () => {
  it('produces UUID v4 with and without crypto.randomUUID (plain-HTTP demo host)', () => {
    assert.match(newRequestId(), UUID_V4);
    const insecure = { getRandomValues: crypto.getRandomValues.bind(crypto) } as Crypto;
    for (let i = 0; i < 20; i++) assert.match(newRequestId(insecure), UUID_V4);
  });
});

describe('request(): Contract B on the browser side', () => {
  it('sends an X-Request-ID and reports a 5xx with the id the server returned', async () => {
    const serverId = '0b5c1f0e-2d7a-4c47-9a5e-3c1d2b4a5f60';
    const sent = stubFetch(() => new Response('{}', { status: 500, headers: { 'X-Request-ID': serverId } }));
    const reports = captureReports();

    const error = await request('debug/sql-fail').catch((e: unknown) => e);
    assert.ok(error instanceof ApiError);
    assert.match(sent[0]!.get('x-request-id') ?? '', UUID_V4);
    assert.equal(error.requestId, serverId);
    assert.equal(error.status, 500);
    assert.deepEqual(reports, [error]);
  });

  it('reports network failures with the id it sent', async () => {
    const sent = stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
    const reports = captureReports();
    const error = (await request('api/orders').catch((e: unknown) => e)) as ApiError;
    assert.equal(error.status, 0);
    assert.equal(error.requestId, sent[0]!.get('x-request-id'));
    assert.equal(reports.length, 1);
  });

  it('does not report 4xx (user input errors)', async () => {
    stubFetch(() => new Response('{}', { status: 400 }));
    const reports = captureReports();
    await assert.rejects(request('api/orders', { method: 'POST', body: '{}' }), ApiError);
    assert.equal(reports.length, 0);
  });

  it('returns the JSON body on success', async () => {
    stubFetch(() => new Response('[{"id":"1"}]', { status: 200 }));
    assert.deepEqual(await request('api/orders'), [{ id: '1' }]);
  });
});
