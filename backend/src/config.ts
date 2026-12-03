import { isComponent, type Component } from './observability/logger.js';

type NodeEnv = 'development' | 'production' | 'test';

export interface AppConfig {
  nodeEnv: NodeEnv;
  port: number;
  databaseUrl: string;
  /** Contract A output file, tailed by Alloy. */
  logFile: string;
  /** Default `component` of every log line written by this process. */
  logComponent: Component;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function readString(env: NodeJS.ProcessEnv, name: string, fallback?: string): string {
  const value = env[name]?.trim();
  if (value) return value;
  if (fallback !== undefined) return fallback;
  throw new ConfigError(`Missing required environment variable ${name}`);
}

function readPort(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError(`${name} must be an integer between 1 and 65535, got "${raw}"`);
  }
  return port;
}

function readNodeEnv(env: NodeJS.ProcessEnv): NodeEnv {
  const value = readString(env, 'NODE_ENV', 'development');
  if (value === 'development' || value === 'production' || value === 'test') return value;
  throw new ConfigError(`NODE_ENV must be development, production or test, got "${value}"`);
}

function readComponent(env: NodeJS.ProcessEnv, name: string, fallback: Component): Component {
  const value = readString(env, name, fallback);
  if (isComponent(value)) return value;
  throw new ConfigError(
    `${name} must be api, worker, web, postgres, webserver or upstream:<name>, got "${value}"`,
  );
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    nodeEnv: readNodeEnv(env),
    port: readPort(env, 'PORT', 3000),
    databaseUrl: readString(env, 'DATABASE_URL', 'postgres://app:app@localhost:5432/app'),
    logFile: readString(env, 'LOG_FILE', '/var/log/app/app.json'),
    logComponent: readComponent(env, 'LOG_COMPONENT', 'api'),
  };
}

export const config = loadConfig();
