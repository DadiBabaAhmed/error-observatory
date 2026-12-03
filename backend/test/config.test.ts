import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ConfigError, loadConfig } from '../src/config.js';

describe('config: observability settings', () => {
  it('defaults to the Contract A path and the api component', () => {
    const config = loadConfig({});
    assert.equal(config.logFile, '/var/log/app/app.json');
    assert.equal(config.logComponent, 'api');
  });

  it('accepts worker and upstream components', () => {
    assert.equal(loadConfig({ LOG_COMPONENT: 'worker' }).logComponent, 'worker');
    assert.equal(loadConfig({ LOG_COMPONENT: 'upstream:payments' }).logComponent, 'upstream:payments');
  });

  it('rejects components outside the contract', () => {
    assert.throws(() => loadConfig({ LOG_COMPONENT: 'backend' }), ConfigError);
    assert.throws(() => loadConfig({ LOG_COMPONENT: 'upstream:' }), ConfigError);
  });
});
