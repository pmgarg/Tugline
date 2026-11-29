/**
 * F031 (N50): `tug telemetry`.
 *
 *   tug telemetry status [--json]       endpoint, queue depth, spool size, last export, last error, redaction settings
 *   tug telemetry purge [--expired]     delete the on-disk spool (--expired: only what retention would remove)
 *
 * Header values are never printed (names only), and neither is a URL's query string.
 */
import { registerCliCommand } from '../commands.js';
import type { HarnessConfig } from '../config.js';
import { parseFlags } from '../schedule/cli.js';
import { listSpool, purgeAllSpool, purgeSpool, readTelemetryState, spoolDir } from './exporter.js';
import { CONTENT_ATTRIBUTES, TELEMETRY_ATTRIBUTES } from './redact.js';
import { displayUrl } from './settings.js';
import { activeExporters, telemetryConfig } from './otel.js';

export interface TelemetryStatus {
  active: boolean;
  reason: string;
  endpoint: string;
  metricsEndpoint: string;
  endpointSource: string;
  endpointError?: string;
  headers: string[];
  includeContent: boolean;
  traces: boolean;
  metrics: boolean;
  redaction: { allowAttributes: string | string[]; contentAttributes: readonly string[]; secrets: string; paths: string; maxAttributeLength: number; maxAttributesPerSpan: number; maxEventsPerSpan: number; hostIds: boolean };
  batch: { maxSpans: number; intervalMs: number };
  metricsIntervalMs: number;
  retry: { maxAttempts: number; initialBackoffMs: number; maxBackoffMs: number; maxRetryAfterMs: number };
  queue: { maxItems: number; depth: number; depthAt?: string; depthPid?: number };
  spool: { dir: string; enabled: boolean; files: number; bytes: number; oldestAgeHours?: number; maxAgeHours: number; maxBytes: number };
  lastExportAt?: string;
  lastError?: string;
  lastErrorAt?: string;
  dropped: { queueFull: number; spoolFull: number; spoolExpired: number; rejected: number; unsent: number };
  managed: { present: boolean; locked: boolean; forced?: string };
  notes: string[];
  projectIgnored: string[];
}

export function telemetryStatus(cfg: HarnessConfig, env: NodeJS.ProcessEnv = process.env, now = Date.now()): TelemetryStatus {
  const t = telemetryConfig(cfg, env);
  const live = activeExporters().find((e) => e.homeDir === cfg.homeDir && e.settings.url === t.url);
  const saved = readTelemetryState(cfg.homeDir);
  const stats = live?.stats ?? saved;
  const files = listSpool(cfg.homeDir);
  const oldest = files.length ? Math.min(...files.map((f) => f.mtimeMs)) : undefined;
  const reason = t.managed.forced === 'off' ? 'disabled by managed policy' : t.active ? (t.managed.forced === 'on' ? 'enabled by managed policy' : t.source === 'env' && t.enabled === undefined ? 'enabled by OTEL_EXPORTER_OTLP_* in the environment' : 'enabled by telemetry.enabled') : t.enabled === false ? 'telemetry.enabled is false' : 'off (default)';
  const trust = cfg.trust;
  return {
    active: t.active && !!t.url,
    reason: t.active && !t.url ? `${reason}, but ${t.endpointError ? `the endpoint was refused: ${t.endpointError}` : 'no endpoint is set'}` : reason,
    endpoint: displayUrl(t.url),
    metricsEndpoint: displayUrl(t.metricsUrl),
    endpointSource: t.source,
    ...(t.endpointError ? { endpointError: t.endpointError } : {}),
    headers: t.headerNames,
    includeContent: t.includeContent,
    traces: t.traces,
    metrics: t.metrics,
    redaction: {
      allowAttributes: t.redaction.allowAttributes ?? `built-in (${TELEMETRY_ATTRIBUTES.length} keys)`,
      contentAttributes: CONTENT_ATTRIBUTES,
      secrets: 'shared secret detector (API keys, tokens, private keys, known secret values, header values)',
      paths: `home → ~, workspace → <workspace>${t.redaction.hashPaths ? ', other paths hashed' : ''}`,
      maxAttributeLength: t.redaction.maxAttributeLength,
      maxAttributesPerSpan: t.redaction.maxAttributesPerSpan,
      maxEventsPerSpan: t.redaction.maxEventsPerSpan,
      hostIds: t.redaction.hostIds,
    },
    batch: t.batch,
    metricsIntervalMs: t.metricsIntervalMs,
    retry: t.retry,
    queue: { maxItems: t.queue.maxItems, depth: live ? live.queueDepth : (saved?.queueDepth ?? 0), ...(live ? {} : saved ? { depthAt: saved.updatedAt, depthPid: saved.pid } : {}) },
    spool: { dir: spoolDir(cfg.homeDir), enabled: t.spool.enabled, files: files.length, bytes: files.reduce((s, f) => s + f.bytes, 0), ...(oldest !== undefined ? { oldestAgeHours: Math.round(((now - oldest) / 3_600_000) * 10) / 10 } : {}), maxAgeHours: t.spool.maxAgeHours, maxBytes: t.spool.maxBytes },
    ...(stats?.lastExportAt ? { lastExportAt: stats.lastExportAt } : {}),
    ...(stats?.lastError ? { lastError: stats.lastError, lastErrorAt: stats.lastErrorAt } : {}),
    dropped: { queueFull: stats?.droppedQueueFull ?? 0, spoolFull: stats?.droppedSpoolFull ?? 0, spoolExpired: stats?.droppedSpoolExpired ?? 0, rejected: stats?.droppedRejected ?? 0, unsent: stats?.droppedUnsent ?? 0 },
    managed: t.managed,
    notes: t.notes,
    projectIgnored: [...(trust?.ignored ?? []), ...(trust?.clamped ?? [])].filter((x) => /: telemetry\b/.test(x)),
  };
}

export function formatTelemetryStatus(s: TelemetryStatus): string {
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(n < 1024 * 1024 ? 2 : 1)} MB`;
  const lines = [
    `telemetry: ${s.active ? 'on' : 'off'} (${s.reason})`,
    `endpoint: ${s.endpoint}${s.endpointSource !== 'none' ? ` (from ${s.endpointSource})` : ''}${s.endpointError ? ` REFUSED: ${s.endpointError}` : ''}`,
    `metrics endpoint: ${s.metricsEndpoint}`,
    `headers: ${s.headers.length ? `${s.headers.join(', ')} (values hidden)` : 'none'}`,
    `signals: traces ${s.traces ? 'on' : 'off'}, metrics ${s.metrics ? 'on' : 'off'}`,
    `content: ${s.includeContent ? 'ON (prompts, model output, tool arguments and results are exported, redacted)' : 'off (prompts, model output, tool arguments and results are never exported)'}`,
    `redaction: allow-list ${Array.isArray(s.redaction.allowAttributes) ? `[${s.redaction.allowAttributes.join(', ')}]` : s.redaction.allowAttributes}; secrets: ${s.redaction.secrets}; paths: ${s.redaction.paths}; caps: ${s.redaction.maxAttributeLength} characters per attribute, ${s.redaction.maxAttributesPerSpan} attributes and ${s.redaction.maxEventsPerSpan} events per span; host ids ${s.redaction.hostIds ? 'on' : 'off'}`,
    `batching: ${s.batch.maxSpans} spans or every ${s.batch.intervalMs} ms; metrics every ${s.metricsIntervalMs} ms; retry: ${s.retry.maxAttempts} attempts, backoff ${s.retry.initialBackoffMs}–${s.retry.maxBackoffMs} ms, Retry-After up to ${s.retry.maxRetryAfterMs} ms`,
    `queue: ${s.queue.depth} of ${s.queue.maxItems} spans${s.queue.depthAt ? ` (process ${s.queue.depthPid}, at ${s.queue.depthAt})` : ''}`,
    `spool: ${s.spool.enabled ? `${s.spool.files} file(s), ${mb(s.spool.bytes)}${s.spool.oldestAgeHours !== undefined ? `, oldest ${s.spool.oldestAgeHours} h` : ''}; kept ${s.spool.maxAgeHours} h, at most ${mb(s.spool.maxBytes)} (${s.spool.dir})` : 'off'}`,
    `last export: ${s.lastExportAt ?? 'never'}`,
    `last error: ${s.lastError ? `${s.lastError} (${s.lastErrorAt})` : 'none'}`,
    `dropped: ${s.dropped.queueFull} (queue full), ${s.dropped.spoolFull} (spool full), ${s.dropped.spoolExpired} (spool expired), ${s.dropped.rejected} (rejected by the collector), ${s.dropped.unsent} (unsent, spool off)`,
  ];
  if (s.managed.present) lines.push(`managed policy: ${s.managed.locked ? 'locked' : 'sets some keys'}${s.managed.forced ? `, forced ${s.managed.forced}` : ''}`);
  for (const n of s.notes) lines.push(`note: ${n}`);
  for (const n of s.projectIgnored) lines.push(`ignored: ${n}`);
  return lines.join('\n');
}

registerCliCommand({
  name: 'telemetry',
  description: 'org telemetry export (OTLP): status, and purge of the local spool',
  usage: 'status [--json] | purge [--expired]',
  help: () =>
    [
      'tug telemetry status [--json]   endpoint, queue depth, spool size, last export and error, redaction settings',
      'tug telemetry purge             delete every spooled (unsent) telemetry batch',
      'tug telemetry purge --expired   delete only what retention (spool.maxAgeHours, spool.maxBytes) removes',
      '',
      'Telemetry is configured in ~/.tugline/config.json ("telemetry") or the managed policy; project config cannot.',
    ].join('\n'),
  needsModel: false,
  run(argv, ctx) {
    const f = parseFlags(argv, ['json', 'expired']);
    switch (f._[0] ?? 'status') {
      case 'status': {
        const s = telemetryStatus(ctx.config);
        ctx.write(f.json ? JSON.stringify(s, null, 2) : formatTelemetryStatus(s));
        return 0;
      }
      case 'purge': {
        if (f.expired) {
          const t = telemetryConfig(ctx.config);
          const r = purgeSpool(ctx.config.homeDir, { maxAgeHours: t.spool.maxAgeHours, maxBytes: t.spool.maxBytes });
          ctx.write(`purged ${r.expired + r.overSize} spool file(s) (${r.expired} expired, ${r.overSize} over the size limit), ${r.bytes} bytes`);
          return 0;
        }
        const r = purgeAllSpool(ctx.config.homeDir);
        ctx.write(`purged ${r.files} spool file(s), ${r.bytes} bytes (${spoolDir(ctx.config.homeDir)})`);
        return 0;
      }
      default:
        ctx.write('usage: tug telemetry status [--json] | tug telemetry purge [--expired]');
        return 2;
    }
  },
});
