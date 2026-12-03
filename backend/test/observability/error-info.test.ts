import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { describeError } from '../../src/observability/error-info.js';

class ConnectionError extends Error {}

/** Same shape as pg's DatabaseError: `name` is the protocol message type, "error". */
class DatabaseError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = 'error';
  }
}

describe('describeError', () => {
  it('uses the class name, even when the subclass did not set `name`', () => {
    assert.equal(describeError(new ConnectionError('refused')).errorType, 'ConnectionError');
    assert.equal(describeError(new TypeError('x')).errorType, 'TypeError');
  });

  it('prefers the class over a misleading `name` (pg DatabaseError) and keeps the code', () => {
    const info = describeError(new DatabaseError('violates check constraint', '23514'));
    assert.equal(info.errorType, 'DatabaseError');
    assert.equal(info.code, '23514');
  });

  it('falls back to `name` for plain Errors with a custom name', () => {
    const error = new Error('invalid');
    error.name = 'ValidationError';
    assert.equal(describeError(error).errorType, 'ValidationError');
  });

  it('includes the cause chain in the stack', () => {
    const root = new ConnectionError('ECONNREFUSED 10.0.0.5:5432');
    const info = describeError(new Error('Failed to create order', { cause: root }));
    assert.match(info.stack ?? '', /^Error: Failed to create order/);
    assert.match(info.stack ?? '', /Caused by: Error: ECONNREFUSED 10\.0\.0\.5:5432/);
  });

  it('handles values that are not Errors', () => {
    assert.deepEqual(describeError('boom'), { errorType: 'NonError', message: 'boom', stack: null, code: null });
    assert.equal(describeError({ reason: 'x', token: 'abc' }).message, '{"reason":"x","token":"[REDACTED]"}');
    assert.equal(describeError(undefined).message, 'undefined');
  });
});
