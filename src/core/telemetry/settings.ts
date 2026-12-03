/**
 * F031 (N50): telemetry export settings, resolved from the user config (`telemetry` in ~/.tugline/config.json, CLI or
 * SDK overrides), the OTLP environment variables and the managed policy (`telemetry` in managed.json). A project
 * config never reaches here: config.ts drops `telemetry` from every project layer (clampTelemetryLayer).
 *
 * Managed scope: every key the managed policy sets wins over the user's; `enabled: false` forces export off (the
 * environment cannot turn it back on), `enabled: true` forces it on; `lock: true` ignores every user telemetry key and
 * the OTLP environment variables, so only the managed values and the defaults apply.
 *
 * Header values may name environment variables (`"Authorization": "Bearer ${OTLP_TOKEN}"`). The expanded values are
 * only handed to the transport; nothing prints them (status shows the header names).
 */
import net from 'node:net';
import type { HarnessConfig } from '../config.js';
import { telemetryTestHooks } from './testHooks.js';

export interface TelemetryRedactionInput {
  /** Attribute keys that may be exported (exact, or a prefix ending in `*`). Replaces the built-in list. */
  allowAttributes?: string[];
  /** Replace file paths in exported strings by a keyed hash (`<path:1a2b3c4d5e6f>`); default false. */
  hashPaths?: boolean;
  /** Longest exported string attribute, in characters (default 1024). */
  maxAttributeLength?: number;
  /** Most attributes on one span, event or data point (default 64); the rest are counted as dropped. */
  maxAttributesPerSpan?: number;
  /** Most events on one span (default 32). */
  maxEventsPerSpan?: number;
  /** Put host.name / host.id / host.arch on the resource (default false). */
  hostIds?: boolean;
}

export interface TelemetryInput {
  enabled?: boolean;
  /** Collector base URL (https). `/v1/traces` and `/v1/metrics` are appended; a URL ending in either is accepted too. */
  endpoint?: string;
  headers?: Record<string, string>;
  serviceName?: string;
  /** Prompts, model output, tool arguments and results (default false). Redaction still applies. */
  includeContent?: boolean;
  traces?: boolean;
  metrics?: boolean;
  /** Allow a collector on a private (intranet) address. Loopback, link-local and metadata addresses stay refused. */
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
  batch?: { maxSpans?: number; intervalMs?: number };
  metricsIntervalMs?: number;
  retry?: { maxAttempts?: number; initialBackoffMs?: number; maxBackoffMs?: number; maxRetryAfterMs?: number };
  queue?: { maxItems?: number };
  spool?: { enabled?: boolean; maxAgeHours?: number; maxBytes?: number; purgeIntervalMs?: number };
  redaction?: TelemetryRedactionInput;
}

/** The managed policy's `telemetry` section: the same keys, plus `lock`. */
export interface ManagedTelemetry extends TelemetryInput {
  lock?: boolean;
}

export interface TelemetrySettings {
  enabled?: boolean;
  endpoint?: string;
  headers?: Record<string, string>;
  serviceName: string;
  includeContent: boolean;
  traces: boolean;
  metrics: boolean;
  allowPrivateNetwork: boolean;
  timeoutMs: number;
  batch: { maxSpans: number; intervalMs: number };
  metricsIntervalMs: number;
  retry: { maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number; maxRetryAfterMs: number };
  queue: { maxItems: number };
  spool: { enabled: boolean; maxAgeHours: number; maxBytes: number; purgeIntervalMs: number };
  redaction: { allowAttributes?: string[]; hashPaths: boolean; maxAttributeLength: number; maxAttributesPerSpan: number; maxEventsPerSpan: number; hostIds: boolean };
}

export const TELEMETRY_DEFAULTS: TelemetrySettings = {
  serviceName: 'tugline',
  includeContent: false,
  traces: true,
  metrics: true,
  allowPrivateNetwork: false,
  timeoutMs: 10_000,
  batch: { maxSpans: 256, intervalMs: 5_000 },
  metricsIntervalMs: 60_000,
  retry: { maxAttempts: 5, initialBackoffMs: 1_000, maxBackoffMs: 30_000, maxRetryAfterMs: 300_000 },
  queue: { maxItems: 2_048 },
  spool: { enabled: true, maxAgeHours: 72, maxBytes: 20 * 1024 * 1024, purgeIntervalMs: 10 * 60_000 },
  redaction: { hashPaths: false, maxAttributeLength: 1_024, maxAttributesPerSpan: 64, maxEventsPerSpan: 32, hostIds: false },
};

export interface ResolvedTelemetry extends TelemetrySettings {
  /** Export (or the injected provider) is on. */
  active: boolean;
  /** The traces URL (`<base>/v1/traces`), when an endpoint is set and accepted. */
  url?: string;
  metricsUrl?: string;
  /** Why the endpoint was refused (http, credentials in the URL, not a URL). */
  endpointError?: string;
  /** Expanded header values, for the transport only. Never print them. */
  headerValues: Record<string, string>;
  headerNames: string[];
  /** Where the endpoint came from. */
  source: 'managed' | 'config' | 'env' | 'none';
  managed: { present: boolean; locked: boolean; forced?: 'on' | 'off' };
  /** Settings that were invalid or ignored (no secret values). */
  notes: string[];
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost') return true;
  if (net.isIPv4(h)) return h.startsWith('127.');
  return h === '::1';
}

/**
 * The collector URL check: https only; plain http only to a loopback address and only while the test hook allows it
 * (no config key can). Credentials in the URL are refused (use headers, which are never printed).
 * Returns the base URL (no trailing `/v1/traces`, `/v1/metrics` or slash).
 */
export function checkEndpoint(raw: unknown): { base?: string; error?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'not a URL' };
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return { error: 'not a URL' };
  }
  if (u.username || u.password) return { error: 'credentials in the URL are refused (put them in telemetry.headers, which are never printed)' };
  if (u.protocol === 'http:') {
    if (!(isLoopbackHost(u.hostname) && telemetryTestHooks().allowInsecureLoopback)) return { error: `plain http is refused (${u.protocol}//${u.host}); the collector must use https` };
  } else if (u.protocol !== 'https:') return { error: `unsupported scheme ${u.protocol}; the collector must use https` };
  u.hash = '';
  let p = u.pathname.replace(/\/+$/, '');
  p = p.replace(/\/v1\/(traces|metrics)$/, '');
  u.pathname = p || '/';
  return { base: `${u.origin}${p}${u.search}` };
}

/** `<base>/v1/<signal>` keeping a query string (some gateways take a tenant parameter). */
export function signalUrl(base: string, signal: 'traces' | 'metrics'): string {
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/v1/${signal}`;
  return u.toString();
}

/** For status and notices: scheme, host and path; the query string is left out (it may carry a token). */
export function displayUrl(url: string | undefined): string {
  if (!url) return '(none)';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? '?…' : ''}`;
  } catch {
    return '(invalid)';
  }
}

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const RESERVED_HEADERS = new Set(['host', 'content-length', 'content-type', 'transfer-encoding', 'connection', 'te', 'upgrade', 'expect']);

/** Expand `${NAME}` from the environment; a header naming a variable that is not set is dropped (with a note). */
export function expandHeaders(h: Record<string, unknown> | undefined, env: NodeJS.ProcessEnv, notes: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  for (const [name, raw] of Object.entries(h)) {
    if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) {
      notes.push(`telemetry.headers: "${name.slice(0, 40)}" is not an allowed header name; dropped`);
      continue;
    }
    if (typeof raw !== 'string') {
      notes.push(`telemetry.headers.${name}: not a string; dropped`);
      continue;
    }
    let missing: string | undefined;
    const value = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, v: string) => {
      const x = env[v];
      if (x === undefined || x === '') missing ??= v;
      return x ?? '';
    });
    if (missing) {
      notes.push(`telemetry.headers.${name}: environment variable ${missing} is not set; header dropped`);
      continue;
    }
    if (/[\r\n\0]/.test(value)) {
      notes.push(`telemetry.headers.${name}: the value contains a line break; dropped`);
      continue;
    }
    out[name] = value;
  }
  return out;
}

/** OTEL_EXPORTER_OTLP_HEADERS: `k=v,k2=v2` (values percent-encoded). */
function envHeaders(env: NodeJS.ProcessEnv): Record<string, string> {
  const raw = env.OTEL_EXPORTER_OTLP_HEADERS;
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const part of raw.split(',')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try {
      out[decodeURIComponent(part.slice(0, i).trim())] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* malformed pair: skipped */
    }
  }
  return out;
}

function num(v: unknown, def: number, min: number, max: number, key: string, notes: string[]): number {
  if (v === undefined) return def;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
    notes.push(`telemetry.${key} ${JSON.stringify(v)} ignored: a number from ${min} to ${max}`);
    return def;
  }
  return v;
}
function bool(v: unknown, def: boolean, key: string, notes: string[]): boolean {
  if (v === undefined) return def;
  if (typeof v !== 'boolean') {
    notes.push(`telemetry.${key} ${JSON.stringify(v)} ignored: true or false`);
    return def;
  }
  return v;
}

/** Layer `over` onto `base` one level deep for the nested sections (managed keys win key by key). */
function layer(base: TelemetryInput, over: TelemetryInput | undefined): TelemetryInput {
  if (!isObj(over)) return base;
  const out: any = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (k === 'lock') continue;
    out[k] = isObj(v) && isObj(out[k]) && k !== 'headers' ? { ...out[k], ...v } : v;
  }
  return out;
}

/** Normalise one merged input into settings; invalid values fall back to the default with a note. */
export function normaliseTelemetry(t: TelemetryInput, notes: string[]): TelemetrySettings {
  const d = TELEMETRY_DEFAULTS;
  const b = isObj(t.batch) ? t.batch : {};
  const r = isObj(t.retry) ? t.retry : {};
  const q = isObj(t.queue) ? t.queue : {};
  const s = isObj(t.spool) ? t.spool : {};
  const x = isObj(t.redaction) ? t.redaction : {};
  let allow: string[] | undefined;
  if (x.allowAttributes !== undefined) {
    if (Array.isArray(x.allowAttributes) && x.allowAttributes.every((k: unknown) => typeof k === 'string' && k.length > 0 && k.length <= 200)) allow = [...x.allowAttributes];
    else notes.push('telemetry.redaction.allowAttributes ignored: a list of attribute keys');
  }
  return {
    enabled: typeof t.enabled === 'boolean' ? t.enabled : undefined,
    endpoint: typeof t.endpoint === 'string' ? t.endpoint : undefined,
    headers: isObj(t.headers) ? (t.headers as Record<string, string>) : undefined,
    serviceName: typeof t.serviceName === 'string' && /^[\w.-]{1,64}$/.test(t.serviceName) ? t.serviceName : d.serviceName,
    includeContent: bool(t.includeContent, d.includeContent, 'includeContent', notes),
    traces: bool(t.traces, d.traces, 'traces', notes),
    metrics: bool(t.metrics, d.metrics, 'metrics', notes),
    allowPrivateNetwork: bool(t.allowPrivateNetwork, d.allowPrivateNetwork, 'allowPrivateNetwork', notes),
    timeoutMs: num(t.timeoutMs, d.timeoutMs, 100, 120_000, 'timeoutMs', notes),
    batch: { maxSpans: Math.floor(num(b.maxSpans, d.batch.maxSpans, 1, 10_000, 'batch.maxSpans', notes)), intervalMs: num(b.intervalMs, d.batch.intervalMs, 10, 3_600_000, 'batch.intervalMs', notes) },
    metricsIntervalMs: num(t.metricsIntervalMs, d.metricsIntervalMs, 10, 3_600_000, 'metricsIntervalMs', notes),
    retry: {
      maxAttempts: Math.floor(num(r.maxAttempts, d.retry.maxAttempts, 1, 20, 'retry.maxAttempts', notes)),
      initialBackoffMs: num(r.initialBackoffMs, d.retry.initialBackoffMs, 1, 600_000, 'retry.initialBackoffMs', notes),
      maxBackoffMs: num(r.maxBackoffMs, d.retry.maxBackoffMs, 1, 3_600_000, 'retry.maxBackoffMs', notes),
      maxRetryAfterMs: num(r.maxRetryAfterMs, d.retry.maxRetryAfterMs, 0, 3_600_000, 'retry.maxRetryAfterMs', notes),
    },
    queue: { maxItems: Math.floor(num(q.maxItems, d.queue.maxItems, 1, 100_000, 'queue.maxItems', notes)) },
    spool: {
      enabled: bool(s.enabled, d.spool.enabled, 'spool.enabled', notes),
      maxAgeHours: num(s.maxAgeHours, d.spool.maxAgeHours, 0, 24 * 365, 'spool.maxAgeHours', notes),
      maxBytes: Math.floor(num(s.maxBytes, d.spool.maxBytes, 0, 1024 * 1024 * 1024, 'spool.maxBytes', notes)),
      purgeIntervalMs: num(s.purgeIntervalMs, d.spool.purgeIntervalMs, 1_000, 86_400_000, 'spool.purgeIntervalMs', notes),
    },
    redaction: {
      ...(allow ? { allowAttributes: allow } : {}),
      hashPaths: bool(x.hashPaths, d.redaction.hashPaths, 'redaction.hashPaths', notes),
      maxAttributeLength: Math.floor(num(x.maxAttributeLength, d.redaction.maxAttributeLength, 16, 65_536, 'redaction.maxAttributeLength', notes)),
      maxAttributesPerSpan: Math.floor(num(x.maxAttributesPerSpan, d.redaction.maxAttributesPerSpan, 1, 256, 'redaction.maxAttributesPerSpan', notes)),
      maxEventsPerSpan: Math.floor(num(x.maxEventsPerSpan, d.redaction.maxEventsPerSpan, 0, 1_024, 'redaction.maxEventsPerSpan', notes)),
      hostIds: bool(x.hostIds, d.redaction.hostIds, 'redaction.hostIds', notes),
    },
  };
}

/**
 * Resolve the effective telemetry settings for a config. `injected` says an embedding app supplied its own tracer
 * provider (setTelemetryProvider): then tracing is on unless explicitly (or by managed policy) off.
 */
export function resolveTelemetry(cfg: HarnessConfig, env: NodeJS.ProcessEnv = process.env, injected = false): ResolvedTelemetry {
  const notes: string[] = [];
  const managed = (cfg.managed?.policy as { telemetry?: ManagedTelemetry } | undefined)?.telemetry;
  const locked = managed?.lock === true;
  const user = isObj(cfg.telemetry) ? (cfg.telemetry as TelemetryInput) : {};
  if (locked && Object.keys(user).length) notes.push(`user telemetry settings ignored: telemetry is locked by managed policy (${Object.keys(user).join(', ')})`);
  const merged = layer(locked ? {} : user, managed);
  const s = normaliseTelemetry(merged, notes);
  // endpoint: managed / user config, then (unless locked) the OTLP environment variables
  let source: ResolvedTelemetry['source'] = 'none';
  let tracesUrl: string | undefined;
  let metricsUrl: string | undefined;
  let endpointError: string | undefined;
  const fromEnv = !locked && managed?.enabled !== false;
  const envBase = fromEnv ? env.OTEL_EXPORTER_OTLP_ENDPOINT : undefined;
  const envTraces = fromEnv ? env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT : undefined;
  const envMetrics = fromEnv ? env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT : undefined;
  const raw = s.endpoint ?? envBase ?? envTraces;
  if (raw !== undefined) {
    source = managed?.endpoint !== undefined ? 'managed' : s.endpoint !== undefined ? 'config' : 'env';
    const c = checkEndpoint(raw);
    if (c.error) endpointError = c.error;
    else {
      tracesUrl = signalUrl(c.base!, 'traces');
      metricsUrl = signalUrl(c.base!, 'metrics');
      // the per-signal variables are full URLs, used as written (OTLP spec)
      if (source === 'env' && envTraces) {
        const t = checkEndpoint(envTraces);
        if (t.error) endpointError = t.error;
        else tracesUrl = envTraces.replace(/#.*$/, '');
      }
    }
    if (source === 'env' && envMetrics && !endpointError) {
      const m = checkEndpoint(envMetrics);
      if (m.error) endpointError = m.error;
      else metricsUrl = envMetrics.replace(/#.*$/, '');
    }
  }
  const envOn = fromEnv && !!(envBase || envTraces);
  const forced = managed?.enabled === false ? 'off' : managed?.enabled === true ? 'on' : undefined;
  const active = forced === 'off' ? false : s.enabled === true || (s.enabled !== false && (envOn || injected));
  // OTEL_EXPORTER_OTLP_HEADERS belongs with the environment's endpoint; configured headers win over it
  const headerValues = expandHeaders({ ...(source === 'env' ? envHeaders(env) : {}), ...(s.headers ?? {}) }, env, notes);
  return {
    ...s,
    active,
    url: tracesUrl,
    metricsUrl,
    endpointError,
    headerValues,
    headerNames: Object.keys(headerValues),
    source,
    managed: { present: !!managed, locked, ...(forced ? { forced } : {}) },
    notes,
  };
}
