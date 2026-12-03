import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createFileSink } from '../../src/observability/file-sink.js';
import { createLogger, type LogRecord, type LoggerOptions } from '../../src/observability/logger.js';
import { CONTRACT_A_KEYS, validateContractA } from '../support/contract-a.js';

const FIXED_NOW = new Date('2026-12-03T15:45:12.123Z');
const REQUEST_ID = '7f3c1d9e-3b5a-4d1c-9a43-1d2f6c7e8a90';

function memoryLogger(overrides: Partial<LoggerOptions> = {}) {
  const lines: string[] = [];
  const logger = createLogger({
    component: 'api',
    sink: (line) => lines.push(line),
    now: () => FIXED_NOW,
    ...overrides,
  });
  const records = () => lines.map((line) => JSON.parse(line) as LogRecord);
  return { logger, lines, records };
}

describe('logger: Contract A structure', () => {
  it('writes exactly one valid JSON line with the ten contract keys in order', () => {
    const { logger, lines, records } = memoryLogger();
    logger.error('Something failed');

    assert.equal(lines.length, 1);
    assert.ok(!lines[0]!.includes('\n'));
    assert.deepEqual(validateContractA(lines[0]!), []);
    assert.deepEqual(Object.keys(records()[0]!), [...CONTRACT_A_KEYS]);
  });

  it('fills missing optional fields with null', () => {
    const { logger, records } = memoryLogger();
    logger.warn('Disk almost full');

    assert.deepEqual(records()[0], {
      timestamp: '2026-12-03T15:45:12.123Z',
      level: 'warn',
      component: 'api',
      message: 'Disk almost full',
      error_type: null,
      stack: null,
      request_id: null,
      session_id: null,
      http: null,
      context: null,
    });
  });

  it('supports warn, error and fatal', () => {
    const { logger, records } = memoryLogger();
    logger.warn('w');
    logger.error('e');
    logger.fatal('f');
    assert.deepEqual(records().map((r) => r.level), ['warn', 'error', 'fatal']);
  });

  it('derives error_type, stack and the end of the message from the error', () => {
    class ConnectionError extends Error {}
    const { logger, records } = memoryLogger();
    logger.error('Failed to create order', {
      error: Object.assign(new ConnectionError('connection refused'), { code: 'ECONNREFUSED' }),
      http: { method: 'POST', path: '/orders', status: 500, duration_ms: 1203 },
      context: { user_id: 42 },
    });

    const record = records()[0]!;
    assert.equal(record.message, 'Failed to create order: connection refused');
    // The stack header uses `name`, which this subclass never set ("Error: ..."); error_type
    // uses the class name instead, which is why both are needed.
    assert.equal(record.error_type, 'ConnectionError');
    assert.match(record.stack ?? '', /^Error: connection refused\n\s+at /);
    assert.deepEqual(record.http, { method: 'POST', path: '/orders', status: 500, duration_ms: 1203 });
    assert.deepEqual(record.context, { error_code: 'ECONNREFUSED', user_id: 42 });
  });

  it('does not repeat the error message when the caller already included it', () => {
    const { logger, records } = memoryLogger();
    logger.error('Upstream said: connection refused', { error: new Error('connection refused') });
    assert.equal(records()[0]!.message, 'Upstream said: connection refused');
  });

  it('accepts an explicit component and error type', () => {
    const { logger, records } = memoryLogger();
    logger.error('Payment API timed out', { component: 'upstream:payments', errorType: 'Timeout' });
    assert.equal(records()[0]!.component, 'upstream:payments');
    assert.equal(records()[0]!.error_type, 'Timeout');
  });
});

describe('logger: request scope', () => {
  it('reads request_id and session_id from the injected scope provider', () => {
    const { logger, records } = memoryLogger({ getScope: () => ({ requestId: REQUEST_ID, sessionId: 's-1' }) });
    logger.error('x');
    assert.equal(records()[0]!.request_id, REQUEST_ID);
    assert.equal(records()[0]!.session_id, 's-1');
  });

  it('lets explicit fields override the scope', () => {
    const other = '00000000-0000-4000-8000-000000000000';
    const { logger, records } = memoryLogger({ getScope: () => ({ requestId: REQUEST_ID }) });
    logger.error('x', { requestId: other });
    assert.equal(records()[0]!.request_id, other);
  });
});

describe('logger: hygiene', () => {
  it('redacts nested secrets in http and context without touching the caller objects', () => {
    const { logger, records } = memoryLogger();
    const context = { user: { id: 1, password: 'p' }, items: [{ api_key: 'k', sku: 'A1' }] };
    logger.error('x', { context });

    assert.deepEqual(records()[0]!.context, {
      user: { id: 1, password: '[REDACTED]' },
      items: [{ api_key: '[REDACTED]', sku: 'A1' }],
    });
    assert.equal(context.user.password, 'p');
  });

  it('scrubs secrets from the message and the stack', () => {
    const { logger, records } = memoryLogger();
    logger.error('DB connect failed', { error: new Error('cannot reach postgres://app:s3cr3t@db/app') });

    const record = records()[0]!;
    assert.ok(!record.message.includes('s3cr3t'));
    assert.ok(!(record.stack ?? '').includes('s3cr3t'));
  });

  it('truncates message to 2 KB and stack to 8 KB (UTF-8 bytes)', () => {
    const { logger, lines, records } = memoryLogger();
    const error = new Error('€'.repeat(5000));
    logger.error('', { error });

    const record = records()[0]!;
    assert.ok(Buffer.byteLength(record.message) <= 2048);
    assert.ok(Buffer.byteLength(record.stack ?? '') <= 8192);
    assert.ok(record.message.endsWith('...[truncated]'));
    assert.deepEqual(validateContractA(lines[0]!), []);
  });

  it('never throws, even when context has a throwing getter', () => {
    const { logger, records } = memoryLogger();
    const hostile = {
      get boom(): never {
        throw new Error('getter exploded');
      },
    };

    assert.doesNotThrow(() => logger.error('Order failed', { context: hostile }));
    assert.equal(records()[0]!.message, 'Order failed [log fields dropped: getter exploded]');
  });
});

describe('file sink', () => {
  it('appends one parseable line per record and creates the directory', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-log-'));
    const file = path.join(dir, 'nested', 'app.json');
    const logger = createLogger({ component: 'api', sink: createFileSink(file) });

    logger.warn('first');
    logger.error('second', { error: new Error('multi\nline\nmessage') });
    logger.fatal('third');

    const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
    assert.equal(lines.length, 3);
    for (const line of lines) assert.deepEqual(validateContractA(line), []);
    assert.deepEqual(lines.map((line) => (JSON.parse(line) as LogRecord).message), [
      'first',
      'second: multi\nline\nmessage',
      'third',
    ]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
