import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { runWithRequestContext } from '../../src/observability/request-context.js';
import { CorrelatedClient, withRequestIdComment } from '../../src/observability/sql-comment.js';

const ID = '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90';

describe('withRequestIdComment', () => {
  it('prefixes the statement with the plan format', () => {
    assert.equal(withRequestIdComment('SELECT 1', ID), `/* request_id=${ID} */ SELECT 1`);
  });

  it('never injects anything that is not a UUID', () => {
    assert.equal(withRequestIdComment('SELECT 1', '*/ DROP TABLE orders; /*'), 'SELECT 1');
    assert.equal(withRequestIdComment('SELECT 1', undefined), 'SELECT 1');
  });
});

describe('CorrelatedClient.query rewriting (no database needed)', () => {
  // Capture what would be sent instead of opening a connection.
  class CapturingClient extends CorrelatedClient {
    sent: unknown[] = [];
  }
  const capture = () => {
    const client = new CapturingClient();
    // Temporarily replace pg.Client.prototype.query, the implementation CorrelatedClient forwards to.
    const parent = Object.getPrototypeOf(CorrelatedClient.prototype) as { query: (...a: unknown[]) => unknown };
    const original = parent.query;
    parent.query = function (this: CapturingClient, config: unknown) {
      this.sent.push(config);
      return Promise.resolve({ rows: [] });
    };
    return { client, restore: () => (parent.query = original) };
  };

  it('annotates strings and query configs, keeps values separate', async () => {
    const { client, restore } = capture();
    try {
      await runWithRequestContext({ requestId: ID }, async () => {
        await client.query('SELECT 1');
        await client.query({ text: 'SELECT $1::int', values: [42] });
      });
      assert.equal(client.sent[0], `/* request_id=${ID} */ SELECT 1`);
      assert.deepEqual(client.sent[1], { text: `/* request_id=${ID} */ SELECT $1::int`, values: [42] });
    } finally {
      restore();
    }
  });

  it('leaves queries alone outside a request, and named prepared statements always', async () => {
    const { client, restore } = capture();
    try {
      await client.query('SELECT 1');
      await runWithRequestContext({ requestId: ID }, () => client.query({ name: 'get-order', text: 'SELECT 1' }));
      assert.equal(client.sent[0], 'SELECT 1');
      assert.deepEqual(client.sent[1], { name: 'get-order', text: 'SELECT 1' });
    } finally {
      restore();
    }
  });
});
