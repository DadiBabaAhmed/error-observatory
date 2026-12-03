import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { validateContractA } from '../support/contract-a.js';

const backendDir = path.resolve(import.meta.dirname, '../..');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'p2-03-'));

/** The regex P3's ingestor uses on the stderr stream (plan §7). */
const STDERR_INGEST = /error|exception|fatal|panic|traceback/i;

function runCrash(kind: 'uncaught' | 'rejection') {
  const dir = tmp();
  const logFile = path.join(dir, 'app.json');
  const result = spawnSync(process.execPath, ['--import', 'tsx', 'test/fixtures/crash.ts', kind], {
    cwd: backendDir,
    env: { ...process.env, LOG_FILE: logFile },
    encoding: 'utf8',
    timeout: 15_000,
  });
  const lines = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n') : [];
  return { result, lines };
}

describe('process handlers (real child processes)', () => {
  it('uncaught exception -> one fatal line on disk, exit code 1', () => {
    const { result, lines } = runCrash('uncaught');
    assert.equal(result.status, 1);
    assert.ok(!result.stdout.includes('still alive'), 'process must not keep running');
    assert.equal(lines.length, 1);
    assert.deepEqual(validateContractA(lines[0]!), []);
    const record = JSON.parse(lines[0]!);
    assert.equal(record.level, 'fatal');
    assert.equal(record.error_type, 'TypeError');
    assert.equal(record.message, 'Process crashed (uncaughtException): kaboom');
  });

  it('unhandled rejection -> one fatal line on disk, exit code 1', () => {
    const { result, lines } = runCrash('rejection');
    assert.equal(result.status, 1);
    assert.equal(lines.length, 1);
    const record = JSON.parse(lines[0]!);
    assert.equal(record.level, 'fatal');
    assert.equal(record.error_type, 'RangeError');
    assert.equal(record.message, 'Process crashed (unhandledRejection): async kaboom');
  });

  it('startup crash before the logger exists lands in stderr.log, as the container redirects it', () => {
    const dir = tmp();
    const stderrLog = path.join(dir, 'stderr.log');
    // Same shape as the Dockerfile CMD: stdout and stderr appended to stderr.log.
    const result = spawnSync(
      'sh',
      ['-c', `exec "${process.execPath}" --import tsx src/server.ts >>"${stderrLog}" 2>&1`],
      {
        cwd: backendDir,
        env: { ...process.env, LOG_FILE: path.join(dir, 'app.json'), LOG_COMPONENT: 'backend' },
        encoding: 'utf8',
        timeout: 15_000,
      },
    );

    assert.equal(result.status, 1);
    const captured = fs.readFileSync(stderrLog, 'utf8');
    assert.match(captured, /ConfigError: LOG_COMPONENT must be/);
    assert.match(captured, STDERR_INGEST, 'P3 stderr stream must pick this up');
    assert.ok(!fs.existsSync(path.join(dir, 'app.json')), 'the logger never started');
  });
});
