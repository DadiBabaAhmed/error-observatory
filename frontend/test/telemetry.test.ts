/**
 * Runs the real Faro Web SDK (in jsdom) against a local HTTP server that stands in for
 * Alloy's /collect, and checks the exact payload the browser would send.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, describe, it } from 'node:test';
import { JSDOM } from 'jsdom';

interface FaroBody {
  meta: { app?: { name?: string } };
  exceptions?: Array<{ type: string; value: string; context?: Record<string, string>; stacktrace?: unknown }>;
}

const received: FaroBody[] = [];
let server: http.Server;
let collectUrl = '';

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      if (req.url === '/collect' && req.method === 'POST') received.push(JSON.parse(body) as FaroBody);
      res.writeHead(202).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  collectUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/collect`;

  // Browser globals for the SDK.
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/app/' });
  const g = globalThis as Record<string, unknown>;
  const win = dom.window as unknown as Record<string, unknown>;
  // Expose every browser global Node lacks (keep Node's fetch: jsdom has none).
  for (const key of Object.getOwnPropertyNames(dom.window)) {
    if (key in g && key !== 'navigator') continue;
    const value = win[key];
    Object.defineProperty(g, key, {
      value: typeof value === 'function' && /^[a-z]/.test(key) ? (value as Function).bind(dom.window) : value,
      configurable: true,
      writable: true,
    });
  }
  // Inherited from EventTarget, so not own properties of window; web-vitals calls them as globals.
  for (const key of ['addEventListener', 'removeEventListener', 'dispatchEvent'] as const) {
    g[key] = dom.window[key].bind(dom.window);
  }
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function exceptionsMatching(text: string) {
  for (let i = 0; i < 40; i++) {
    const found = received.flatMap((body) => body.exceptions ?? []).filter((e) => e.value.includes(text));
    if (found.length > 0) return found;
    await sleep(100);
  }
  throw new Error(`Faro never sent an exception containing "${text}"`);
}

describe('Faro telemetry (real SDK, payload captured over HTTP)', () => {
  it('sends failed API calls with request_id in the exception context', async () => {
    const { initTelemetry, reportApiFailure } = await import('../src/telemetry.js');
    const { ApiError } = await import('../src/api.js');
    initTelemetry(collectUrl);

    const requestId = '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90';
    reportApiFailure(new ApiError('GET debug/sql-fail failed with HTTP 500', 500, requestId));

    const [exception] = await exceptionsMatching('debug/sql-fail');
    assert.equal(exception!.type, 'ApiError');
    assert.equal(exception!.context?.request_id, requestId);
    assert.equal(exception!.context?.http_status, '500');
    assert.equal(received[0]!.meta.app?.name, 'orders-frontend');
  });

  it('captures uncaught browser exceptions automatically', async () => {
    const error = new Error('Deliberate frontend error from the "Throw frontend error" button');
    window.dispatchEvent(new window.ErrorEvent('error', { error, message: error.message }));

    const [exception] = await exceptionsMatching('Throw frontend error');
    assert.equal(exception!.type, 'Error');
    assert.ok(exception!.stacktrace, 'stack frames are sent');
  });
});
