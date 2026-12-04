import { config } from '../config.js';
import { createFileSink } from './file-sink.js';
import { createLogger } from './logger.js';
import { currentRequestContext } from './request-context.js';

/** The application-wide Contract A logger. Import this; use createLogger only in tests. */
export const logger = createLogger({
  component: config.logComponent,
  sink: createFileSink(config.logFile),
  getScope: currentRequestContext,
});

export type { Component, HttpInfo, LogFields, Logger } from './logger.js';
