import { getWebInstrumentations, initializeFaro, type Faro } from '@grafana/faro-web-sdk';
import type { ApiError } from './api';

export interface ErrorSink {
  pushError(error: Error, options?: { context?: Record<string, string> }): void;
}

/**
 * P2-06: official Grafana Faro Web SDK. Uncaught exceptions and unhandled rejections are
 * captured by its default instrumentations; events go to /collect, which Caddy forwards to
 * Alloy's faro.receiver (same origin, so no CORS in the demo).
 */
let instance: Faro | undefined;

export function initTelemetry(url: string = import.meta.env?.VITE_FARO_URL ?? '/collect'): void {
  // Keep the returned instance rather than the SDK's exported `faro` binding, which is a stale
  // snapshot when the SDK is loaded as CommonJS.
  instance = initializeFaro({
    url,
    app: { name: 'orders-frontend', version: '0.1.0', environment: import.meta.env?.MODE ?? 'production' },
    instrumentations: getWebInstrumentations({
      captureConsole: false, // console noise is not an error
      enablePerformanceInstrumentation: false, // we only collect errors
    }),
  });
}

/** Sends a failed API call to Faro with the request_id that P3 uses to build the trace. */
export function reportApiFailure(error: ApiError, sink: ErrorSink | undefined = instance?.api): void {
  sink?.pushError(error, {
    context: {
      request_id: error.requestId,
      http_status: String(error.status),
    },
  });
}
