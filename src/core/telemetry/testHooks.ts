/**
 * F031: seams for the telemetry tests. Nothing in any config file, environment variable or CLI flag reaches these:
 * only code that imports this module and calls `setTelemetryTestHooks` (the test suite) can change them.
 *
 *   allowInsecureLoopback  plain http to 127.0.0.1 / ::1 / localhost (a mock collector); everything else stays https only
 *   sleep, random, now     deterministic backoff and retention tests
 */
export interface TelemetryTestHooks {
  allowInsecureLoopback?: boolean;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  now?: () => number;
}

let hooks: TelemetryTestHooks = {};

export function setTelemetryTestHooks(h: TelemetryTestHooks | undefined): void {
  hooks = { ...(h ?? {}) };
}

export function telemetryTestHooks(): Readonly<TelemetryTestHooks> {
  return hooks;
}

export const nowMs = (): number => (hooks.now ? hooks.now() : Date.now());
