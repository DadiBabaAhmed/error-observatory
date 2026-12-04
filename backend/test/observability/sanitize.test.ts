import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { REDACTED, sanitize, scrubSecrets, truncateUtf8 } from '../../src/observability/sanitize.js';

describe('sanitize: key-based redaction', () => {
  it('redacts sensitive keys at any depth, including inside arrays', () => {
    const input = {
      user: { id: 42, password: 'hunter2', profile: { apiKey: 'abc' } },
      headers: { Authorization: 'Bearer xyz', cookie: 'sid=1', accept: 'application/json' },
      sessions: [{ refresh_token: 't1', device: 'phone' }, [{ client_secret: 's' }]],
    };

    assert.deepEqual(sanitize(input), {
      user: { id: 42, password: REDACTED, profile: { apiKey: REDACTED } },
      headers: { Authorization: REDACTED, cookie: REDACTED, accept: 'application/json' },
      sessions: [{ refresh_token: REDACTED, device: 'phone' }, [{ client_secret: REDACTED }]],
    });
  });

  it('redacts the whole value of a sensitive key, even an object', () => {
    assert.deepEqual(sanitize({ secrets: { a: 1, b: [2] } }), { secrets: REDACTED });
  });

  it('does not mutate the original object', () => {
    const input = { password: 'hunter2', nested: { token: 't', list: [{ key: 'k' }] } };
    const snapshot = structuredClone(input);
    sanitize(input);
    assert.deepEqual(input, snapshot);
  });

  it('replaces cycles but keeps shared (non-circular) references', () => {
    const shared = { name: 'shared' };
    const input: Record<string, unknown> = { a: shared, b: shared };
    input.self = input;

    assert.deepEqual(sanitize(input), { a: { name: 'shared' }, b: { name: 'shared' }, self: '[Circular]' });
  });

  it('converts values JSON cannot represent', () => {
    const result = sanitize({
      big: 10n,
      when: new Date('2026-12-03T15:45:12.123Z'),
      err: new TypeError('bad input'),
      buf: Buffer.from('abc'),
      fn: () => 1,
      nan: Number.NaN,
    });

    assert.deepEqual(result, {
      big: '10',
      when: '2026-12-03T15:45:12.123Z',
      err: { name: 'TypeError', message: 'bad input' },
      buf: '[Buffer 3 bytes]',
      fn: '[Function]',
      nan: 'NaN',
    });
    assert.doesNotThrow(() => JSON.stringify(result));
  });

  it('bounds depth and array length', () => {
    const deep = { l1: { l2: { l3: { l4: { l5: { l6: { l7: 'too deep' } } } } } } };
    assert.match(JSON.stringify(sanitize(deep)), /\[MaxDepth\]/);

    const long = sanitize(Array.from({ length: 60 }, (_, i) => i)) as unknown[];
    assert.equal(long.length, 51);
    assert.equal(long.at(-1), '[+10 more items]');
  });
});

describe('scrubSecrets: secrets inside free text', () => {
  it('removes credentials from connection strings', () => {
    assert.equal(
      scrubSecrets('connect failed: postgres://app:s3cr3t@db:5432/app'),
      `connect failed: postgres://app:${REDACTED}@db:5432/app`,
    );
  });

  it('removes bearer tokens and key=value / JSON-style secrets', () => {
    assert.equal(scrubSecrets('Authorization: Bearer abc.def.ghi'), `Authorization: ${REDACTED} ${REDACTED}`);
    assert.equal(scrubSecrets('login password=hunter2 user=bob'), `login password=${REDACTED} user=bob`);
    assert.equal(scrubSecrets('{"api_key":"abc123","x":1}'), `{"api_key":${REDACTED},"x":1}`);
  });

  it('leaves ordinary database messages alone', () => {
    const message = 'duplicate key value violates unique constraint "orders_pkey"';
    assert.equal(scrubSecrets(message), message);
  });
});

describe('truncateUtf8', () => {
  it('returns short text unchanged', () => {
    assert.equal(truncateUtf8('hello', 2048), 'hello');
  });

  it('limits the result to maxBytes and marks the cut', () => {
    const result = truncateUtf8('a'.repeat(5000), 2048);
    assert.equal(Buffer.byteLength(result), 2048);
    assert.ok(result.endsWith('...[truncated]'));
  });

  it('never splits a multi-byte character', () => {
    for (const unit of ['é', '€', '😀']) {
      for (let max = 20; max < 30; max++) {
        const result = truncateUtf8(unit.repeat(100), max);
        assert.ok(Buffer.byteLength(result) <= max, `${unit} @ ${max}`);
        assert.ok(!result.includes('�'), `split character for ${unit} @ ${max}`);
      }
    }
  });
});
