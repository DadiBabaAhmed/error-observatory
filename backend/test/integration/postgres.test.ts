/**
 * against a real PostgreSQL with jsonlog. Skipped unless both variables are set:
 *   TEST_DATABASE_URL  e.g. postgres://app:app@localhost:5432/app  (needs the orders table)
 *   TEST_PG_LOG_DIR    directory where PostgreSQL writes pg-*.json
 * Run: npm run test:integration
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, describe, it } from 'node:test';
import pg from 'pg';
import { runWithRequestContext } from '../../src/observability/request-context.js';
import { CorrelatedClient } from '../../src/observability/sql-comment.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const logDir = process.env.TEST_PG_LOG_DIR;
const skip = !databaseUrl || !logDir ? 'TEST_DATABASE_URL and TEST_PG_LOG_DIR not set' : false;

interface PgLogLine {
  error_severity?: string;
  state_code?: string;
  message?: string;
  statement?: string;
  application_name?: string;
}

/** Waits for the PostgreSQL log line whose statement carries `requestId`. */
async function findPgLine(requestId: string): Promise<PgLogLine> {
  for (let attempt = 0; attempt < 30; attempt++) {
    for (const file of fs.readdirSync(logDir!).filter((f) => f.endsWith('.json'))) {
      for (const line of fs.readFileSync(path.join(logDir!, file), 'utf8').split('\n')) {
        if (line.includes(`request_id=${requestId}`)) return JSON.parse(line) as PgLogLine;
      }
    }
    await sleep(100);
  }
  throw new Error(`no PostgreSQL log line for request_id=${requestId}`);
}

describe('SQL request-ID comment on a real PostgreSQL', { skip }, () => {
  const pool = new pg.Pool({ connectionString: databaseUrl, application_name: 'api', Client: CorrelatedClient });
  after(() => pool.end());

  it('pool.query: failing INSERT is logged with the request id comment and application_name', async () => {
    const requestId = randomUUID();
    const error = await runWithRequestContext({ requestId }, () =>
      pool.query('INSERT INTO orders (item, quantity) VALUES ($1, $2)', ['sugar', 0]).catch((e: unknown) => e),
    );
    assert.equal((error as { code?: string }).code, '23514');

    const line = await findPgLine(requestId);
    assert.equal(line.error_severity, 'ERROR');
    assert.equal(line.state_code, '23514');
    assert.equal(line.application_name, 'api');
    assert.equal(line.statement, `/* request_id=${requestId} */ INSERT INTO orders (item, quantity) VALUES ($1, $2)`);
    // P3's extraction regex from plan §7:
    assert.equal(/request_id=([0-9a-f-]{36})/.exec(line.statement ?? '')?.[1], requestId);
    assert.ok(!line.statement?.includes('sugar'), 'parameter values must not appear in the log');
  });

  it('pool.connect + transaction: statements inside BEGIN/ROLLBACK are annotated too', async () => {
    const requestId = randomUUID();
    const client = await pool.connect();
    try {
      await runWithRequestContext({ requestId }, async () => {
        await client.query('BEGIN');
        await client.query('INSERT INTO orders (item, quantity) VALUES ($1, $2)', ['tea', 1]);
        const error = await client.query('SELECT id FROM missing_table_for_demo').catch((e: unknown) => e);
        assert.equal((error as { code?: string }).code, '42P01');
        await client.query('ROLLBACK');
      });
    } finally {
      client.release();
    }
    const line = await findPgLine(requestId);
    assert.equal(line.state_code, '42P01');
    assert.match(line.statement ?? '', /^\/\* request_id=[0-9a-f-]{36} \*\/ SELECT id FROM missing_table_for_demo$/);
  });

  it('named prepared statements still work when executed twice in different requests', async () => {
    for (const requestId of [randomUUID(), randomUUID()]) {
      const result = await runWithRequestContext({ requestId }, () =>
        pool.query({ name: 'count-orders', text: 'SELECT count(*)::int AS n FROM orders' }),
      );
      assert.equal(typeof result.rows[0].n, 'number');
    }
  });
});
