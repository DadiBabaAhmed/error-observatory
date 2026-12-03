/**
 * Child process used by process-handlers.test.ts.
 * Usage: node --import tsx crash.ts <uncaught|rejection>   (LOG_FILE must be set)
 */
import { createFileSink } from '../../src/observability/file-sink.js';
import { createLogger } from '../../src/observability/logger.js';
import { installProcessHandlers } from '../../src/observability/process-handlers.js';

const logger = createLogger({ component: 'api', sink: createFileSink(process.env.LOG_FILE!) });
installProcessHandlers({ logger, shutdown: (code) => process.exit(code) });

setTimeout(() => {
  if (process.argv[2] === 'rejection') void Promise.reject(new RangeError('async kaboom'));
  else throw new TypeError('kaboom');
}, 10);
setTimeout(() => console.log('still alive'), 2000);
