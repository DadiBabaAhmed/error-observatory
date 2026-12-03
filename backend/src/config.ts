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
  /** Requests unanswered after this get a 504 and an error line (P2-04). */
  requestTimeoutMs: number;
  /** Base URL of the payments API called through the upstream client (P2-04). */
  paymentsUrl: string;
  upstreamTimeoutMs: number;
  /** Fault-injection routes under /debug (P2-07). Off by default in production. */
  enableDebugRoutes: boolean;
  /** Built frontend served by the API in the container; unset in development. */
  staticDir: string | undefined;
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

function readInteger(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new ConfigError(`${name} must be an integer >= ${min}, got "${raw}"`);
  }
  return value;
}

function readBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new ConfigError(`${name} must be true or false, got "${raw}"`);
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
  const nodeEnv = readNodeEnv(env);
  const port = readPort(env, 'PORT', 3000);
  return {
    nodeEnv,
    port,
    databaseUrl: readString(env, 'DATABASE_URL', 'postgres://app:app@localhost:5432/app'),
    logFile: readString(env, 'LOG_FILE', '/var/log/app/app.json'),
    logComponent: readComponent(env, 'LOG_COMPONENT', 'api'),
    requestTimeoutMs: readInteger(env, 'REQUEST_TIMEOUT_MS', 10_000, 100),
    paymentsUrl: readString(env, 'UPSTREAM_PAYMENTS_URL', `http://127.0.0.1:${port}/debug/mock-upstream/`),
    upstreamTimeoutMs: readInteger(env, 'UPSTREAM_TIMEOUT_MS', 3_000, 100),
    enableDebugRoutes: readBoolean(env, 'ENABLE_DEBUG_ROUTES', nodeEnv !== 'production'),
    staticDir: env.STATIC_DIR?.trim() || undefined,
  };
}

export const config = loadConfig();
