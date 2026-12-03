import fs from 'node:fs';
import path from 'node:path';
import type { LogSink } from './logger.js';

/**
 * Appends one line per log record to `filePath` (Contract A: /var/log/app/app.json).
 *
 * Writes are synchronous on purpose: error lines are rare, and a `fatal` line written just
 * before `process.exit()` must already be on disk. A buffered stream could lose it.
 * Opening the file at startup makes a missing volume or bad permissions fail immediately and
 * loudly, instead of losing every error silently later.
 */
export function createFileSink(filePath: string): LogSink {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const fd = fs.openSync(filePath, 'a');
  let failureReported = false;

  return (line) => {
    try {
      fs.writeSync(fd, `${line}\n`);
    } catch (error) {
      // Last resort: keep the event on stderr (captured as stderr.log) rather than drop it.
      if (!failureReported) {
        failureReported = true;
        const reason = error instanceof Error ? error.message : String(error);
        process.stderr.write(`[logger] cannot write to ${filePath}: ${reason}\n`);
      }
      process.stderr.write(`${line}\n`);
    }
  };
}
