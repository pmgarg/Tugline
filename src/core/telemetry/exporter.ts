/**
 * F031 (N50): the OTLP/HTTP exporter. Spans (already redacted, see redact.ts) wait in a bounded in-memory queue; a
 * batch goes out when `batch.maxSpans` are waiting or every `batch.intervalMs`; metrics every `metricsIntervalMs`.
 *
 * Transport (the hardened web client, tools/web.ts): https only (plain http only to loopback through the test hook),
 * the collector's address checked with the SSRF guard and the connection pinned to it (no DNS rebinding), redirects
 * never followed (they could carry the headers elsewhere). With `allowPrivateNetwork` an intranet address is allowed;
 * loopback, link-local and metadata addresses never are. Header values never appear in errors, status or logs.
 *
 * Retry: 429, 5xx (not 501) and network errors are retried with exponential backoff and jitter, honouring
 * Retry-After (up to retry.maxRetryAfterMs), at most retry.maxAttempts attempts. A batch that still could not be sent
 * goes to the on-disk spool (<home>/telemetry/spool, directory 0700, files 0600), which is sent first after the next
 * successful export (offline → recovery). Other statuses (400, 401, 403, 404, 413, redirects) drop the batch.
 *
 * Bounded: the queue drops its OLDEST span when full; the spool drops its oldest file when over spool.maxBytes and
 * deletes files older than spool.maxAgeHours (at start, every spool.purgeIntervalMs and before each write). Every drop
 * is counted (status, and the tugline.telemetry.dropped metric).
 *
 * Never blocks the agent: adding a span is a synchronous push; everything else runs on unref'd timers. Shutdown
 * (shutdownTelemetry, beforeExit, VS Code deactivate) flushes with a short deadline; what is left goes to the spool,
 * and a hard `process.exit` spools the queue synchronously.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { assertPublicUrl, embeddedIPv4, fetchText, guardingProxyFor, ipv6Bytes, UnresolvedHostError } from '../tools/web.js';
import { ToolError } from '../tools/types.js';
import { redactSecrets } from '../util/text.js';
import { TUGLINE_VERSION } from '../policy/managed.js';
import { encodeMetrics, encodeTraces, msToNano, type Scope, type SpanRecord } from './otlp.js';
import { MetricsRecorder } from './metrics.js';
import { Redactor, type Attrs } from './redact.js';
import { displayUrl, isLoopbackHost, type ResolvedTelemetry } from './settings.js';
import { nowMs, telemetryTestHooks } from './testHooks.js';

export type Signal = 'traces' | 'metrics';

export interface ExporterStats {
  exportedSpans: number;
  exportedMetricBatches: number;
  droppedQueueFull: number;
  droppedSpoolFull: number;
  droppedSpoolExpired: number;
  droppedRejected: number;
  /** batches that could not be sent while the spool is off */
  droppedUnsent: number;
  spooledBatches: number;
  drainedBatches: number;
  attempts: number;
  lastExportAt?: string;
  lastError?: string;
  lastErrorAt?: string;
}

export interface TelemetryState extends ExporterStats {
  updatedAt: string;
  pid: number;
  endpoint: string;
  queueDepth: number;
}

export const telemetryDir = (home: string): string => path.join(home, 'telemetry');
export const spoolDir = (home: string): string => path.join(telemetryDir(home), 'spool');
export const stateFile = (home: string): string => path.join(telemetryDir(home), 'state.json');

const SPOOL_FILE = /^(traces|metrics)-(\d{13})-(\d+)-(\d+)\.json$/;
const CLAIM_STALE_MS = 10 * 60_000;

function ensureDir(d: string): void {
  fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(d, 0o700);
  } catch {
    /* not ours to change */
  }
}

/** Write `data` to `file` atomically with mode 0600. */
function writePrivate(file: string, data: string): void {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export interface SpoolEntry {
  file: string;
  name: string;
  signal: Signal;
  bytes: number;
  mtimeMs: number;
}

/** Spool files (claimed ones included when `withClaims`), oldest first. */
export function listSpool(home: string, withClaims = false): SpoolEntry[] {
  const dir = spoolDir(home);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: SpoolEntry[] = [];
  for (const name of names) {
    const base = name.replace(/\.claim-\d+$/, '');
    const m = SPOOL_FILE.exec(base);
    if (!m || (!withClaims && base !== name)) continue;
    try {
      const st = fs.statSync(path.join(dir, name));
      if (st.isFile()) out.push({ file: path.join(dir, name), name, signal: m[1] as Signal, bytes: st.size, mtimeMs: st.mtimeMs });
    } catch {
      /* gone meanwhile */
    }
  }
  // F031 re-review: in the order the files were written (time, then the writer's sequence number), whatever the
  // signal: a metrics snapshot must never overtake a later one, nor spans the ones written before them
  const key = (n: string): number[] => {
    const m = SPOOL_FILE.exec(n.replace(/\.claim-\d+$/, ''))!;
    return [Number(m[2]), Number(m[4]), Number(m[3])];
  };
  return out.sort((a, b) => {
    const x = key(a.name);
    const y = key(b.name);
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return a.name.localeCompare(b.name);
  });
}

/**
 * Retention: delete spool files older than maxAgeHours, then the oldest until the spool is within maxBytes
 * (minus `reserve`, room for a file about to be written). Abandoned claims (a process that died mid-send) are
 * returned to the spool first. Returns what was removed.
 */
export function purgeSpool(home: string, opts: { maxAgeHours: number; maxBytes: number; reserve?: number; now?: number }): { expired: number; overSize: number; bytes: number } {
  const now = opts.now ?? nowMs();
  const res = { expired: 0, overSize: 0, bytes: 0 };
  for (const e of listSpool(home, true)) {
    if (e.name.includes('.claim-') && now - e.mtimeMs > CLAIM_STALE_MS) {
      try {
        fs.renameSync(e.file, e.file.replace(/\.claim-\d+$/, ''));
      } catch {
        /* someone else did */
      }
    }
  }
  const files = listSpool(home);
  const maxAge = opts.maxAgeHours * 3_600_000;
  const keep: SpoolEntry[] = [];
  for (const e of files) {
    const born = Number(SPOOL_FILE.exec(e.name)?.[2] ?? e.mtimeMs);
    if (now - Math.min(born, e.mtimeMs) > maxAge) {
      if (rm(e.file)) (res.expired++, (res.bytes += e.bytes));
    } else keep.push(e);
  }
  let total = keep.reduce((s, e) => s + e.bytes, 0);
  const limit = opts.maxBytes - (opts.reserve ?? 0);
  for (const e of keep) {
    if (total <= limit) break;
    if (rm(e.file)) (res.overSize++, (res.bytes += e.bytes), (total -= e.bytes));
  }
  return res;
}

/** `tug telemetry purge`: every spool file (and abandoned claims). */
export function purgeAllSpool(home: string): { files: number; bytes: number } {
  let files = 0;
  let bytes = 0;
  for (const e of listSpool(home, true)) if (rm(e.file)) (files++, (bytes += e.bytes));
  return { files, bytes };
}

function rm(f: string): boolean {
  try {
    fs.unlinkSync(f);
    return true;
  } catch {
    return false;
  }
}

export function readTelemetryState(home: string): TelemetryState | undefined {
  try {
    return JSON.parse(fs.readFileSync(stateFile(home), 'utf8')) as TelemetryState;
  } catch {
    return undefined;
  }
}

/** Addresses a collector may never be on, even with allowPrivateNetwork: loopback, link-local, metadata, unspecified, multicast. */
export function forbiddenCollectorAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (net.isIPv4(v)) {
    const [a, b] = v.split('.').map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254) || a! >= 224 || (a === 100 && b === 100); // 100.100.100.200: Alibaba metadata
  }
  const bytes = ipv6Bytes(v);
  if (!bytes) return true; // not an address that can be checked
  if (bytes[0] === 0xfd && bytes[1] === 0 && bytes[2] === 0x0e && bytes[3] === 0xc2) return true; // AWS fd00:ec2::/32 (IMDS, ECS/EKS)
  // F031 round 3: GCP's IPv6 metadata server fd20:ce::254 (the floor's shared metadata-address list will replace these two)
  if (bytes.every((x, i) => x === [0xfd, 0x20, 0, 0xce, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x02, 0x54][i])) return true;
  // T463: the IPv4 an IPv6 form embeds (::, ::1, mapped, compatible, translated, NAT64 incl. local-use, 6to4, Teredo)
  if (embeddedIPv4(v).some(forbiddenCollectorAddress)) return true;
  const first = (bytes[0]! << 8) | bytes[1]!;
  return (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00; // link-local, multicast
}

/** Retry-After: delay-seconds or an HTTP date → ms (undefined when absent or unreadable). */
export function parseRetryAfter(v: string | undefined, now = nowMs()): number | undefined {
  if (!v) return undefined;
  const t = v.trim();
  if (/^\d+$/.test(t)) return Number(t) * 1000;
  const d = Date.parse(t);
  return Number.isFinite(d) ? Math.max(0, d - now) : undefined;
}

export function backoffMs(attempt: number, retry: ResolvedTelemetry['retry'], random = Math.random): number {
  const base = Math.min(retry.maxBackoffMs, retry.initialBackoffMs * 2 ** (attempt - 1));
  return Math.round(base / 2 + random() * (base / 2));
}

type SendResult = { ok: true; rejected?: number; note?: string } | { ok: false; retriable: boolean; error: string };

const sleep = (ms: number, signal?: AbortSignal): Promise<void> => {
  const h = telemetryTestHooks().sleep;
  if (h) return h(ms);
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    t.unref?.();
    signal?.addEventListener('abort', () => (clearTimeout(t), r()), { once: true });
  });
};

export interface ExporterOptions {
  settings: ResolvedTelemetry;
  homeDir: string;
  /** web.proxyBlocksPrivate / sandbox.containerSession: whether an unresolvable name may go through the proxy (T068). */
  webCfg?: { web?: { proxyBlocksPrivate?: boolean }; sandbox?: unknown };
}

export class TelemetryExporter {
  readonly settings: ResolvedTelemetry;
  readonly homeDir: string;
  readonly redactor: Redactor;
  readonly metrics: MetricsRecorder;
  readonly stats: ExporterStats = { exportedSpans: 0, exportedMetricBatches: 0, droppedQueueFull: 0, droppedSpoolFull: 0, droppedSpoolExpired: 0, droppedRejected: 0, droppedUnsent: 0, spooledBatches: 0, drainedBatches: 0, attempts: 0 };
  private queue: SpanRecord[] = [];
  private inflight: { signal: Signal; body: string; taken?: boolean }[] = [];
  /** MetricsRecorder.version at the last successful metrics export */
  private metricsSent = -1;
  private chain: Promise<void> = Promise.resolve();
  private timers: NodeJS.Timeout[] = [];
  private closed = false;
  /** aborts in-flight requests (shutdown deadline) */
  private stopCtl = new AbortController();
  /** wakes backoff sleeps of exports without a deadline (shutdown takes over with its own) */
  private wakeCtl = new AbortController();
  private resource: Attrs;
  private scope: Scope;
  private webCfg: ExporterOptions['webCfg'];
  private kicked = false;

  constructor(o: ExporterOptions) {
    this.settings = o.settings;
    this.homeDir = o.homeDir;
    this.webCfg = o.webCfg;
    const r = o.settings.redaction;
    this.redactor = new Redactor({ includeContent: o.settings.includeContent, allowAttributes: r.allowAttributes, hashPaths: r.hashPaths, maxAttributeLength: r.maxAttributeLength, maxAttributesPerSpan: r.maxAttributesPerSpan, maxEventsPerSpan: r.maxEventsPerSpan, tuglineHome: o.homeDir, extraSecrets: Object.values(o.settings.headerValues) });
    this.metrics = new MetricsRecorder((a) => this.redactor.attributes(a).attrs, nowMs());
    this.scope = { name: 'tugline', version: TUGLINE_VERSION };
    this.resource = this.redactor.attributes(resourceAttributes(o.settings)).attrs;
    this.purge();
    const every = (ms: number, f: () => void) => {
      const t = setInterval(f, ms);
      t.unref?.();
      this.timers.push(t);
    };
    if (o.settings.traces) every(o.settings.batch.intervalMs, () => void this.flush());
    if (o.settings.metrics) every(o.settings.metricsIntervalMs, () => void this.flush({ metrics: true }));
    every(o.settings.spool.purgeIntervalMs, () => this.purge());
    // a spool left by an earlier (offline) session goes out soon after start
    if (listSpool(this.homeDir).length) setTimeout(() => void this.flush(), 0).unref?.();
  }

  get queueDepth(): number {
    return this.queue.length;
  }

  /** Synchronous and O(1): never blocks the agent loop. The span is already redacted (NativeSpan filters on set). */
  addSpan(s: SpanRecord): void {
    if (!this.settings.traces) return;
    if (this.queue.length >= this.settings.queue.maxItems) {
      this.queue.shift();
      this.stats.droppedQueueFull++;
      this.metrics.dropped('queue_full');
    }
    this.queue.push(s);
    if (this.queue.length >= this.settings.batch.maxSpans) this.kick();
  }

  /** Flush soon (next tick), without waiting. */
  kick(): void {
    if (this.kicked || this.closed) return;
    this.kicked = true;
    setImmediate(() => {
      this.kicked = false;
      void this.flush();
    }).unref?.();
  }

  /**
   * Send the spool (oldest first, in the order it was written), then what is queued, then the current metrics
   * snapshot when `metrics` is set. Serialised: one export at a time. `deadline` (epoch ms) bounds retries and request
   * time (shutdown).
   *
   * F031 re-review: the collector gets the data in the order it was made. Metrics are cumulative, so a spooled (older)
   * snapshot that arrived after the current one made a counter go down at the collector (and is an out-of-order sample
   * for a Prometheus remote-write backend). While the spool cannot be drained (the collector is still down) nothing
   * newer is sent in front of it: the queue and the current snapshot are spooled behind it.
   */
  flush(o: { metrics?: boolean; deadline?: number } = {}): Promise<void> {
    const run = () => this.doFlush(o).catch(() => undefined);
    this.chain = this.chain.then(run, run);
    return this.chain;
  }

  private async doFlush(o: { metrics?: boolean; deadline?: number }): Promise<void> {
    let failed = false;
    const before = this.stats.attempts + this.stats.droppedQueueFull + this.stats.droppedSpoolExpired;
    const wantMetrics = () => !!o.metrics && this.settings.metrics && !this.metrics.empty && this.metrics.version !== this.metricsSent;
    const snapshotBody = () => encodeMetrics(this.resource, this.scope, this.metrics.snapshot(), msToNano(this.metrics.startMs), msToNano(nowMs()));
    // 1. the spool first. With nothing new to send (an idle tick) one probe attempt per file is enough; otherwise the
    //    full retries, as for a fresh batch
    if (this.settings.spool.enabled && listSpool(this.homeDir).length) {
      const busy = this.queue.length > 0 || wantMetrics() || o.deadline !== undefined;
      if (!(await this.drainSpool(o.deadline, busy ? undefined : 1))) {
        // still down (or out of time): what is newer goes behind the spool, never in front of it
        failed = true;
        while (this.queue.length) this.spoolWrite('traces', encodeTraces(this.resource, this.scope, this.queue.splice(0, this.settings.batch.maxSpans)));
        if (wantMetrics()) {
          this.metrics.queueDepth(0);
          this.metricsSent = this.metrics.version;
          this.spoolWrite('metrics', snapshotBody());
        }
      }
    }
    // 2. the queue, in order
    while (this.queue.length && !failed) {
      const batch = this.queue.splice(0, this.settings.batch.maxSpans);
      const body = encodeTraces(this.resource, this.scope, batch);
      const r = await this.deliver('traces', body, batch.length, o.deadline);
      if (r === 'sent') this.stats.exportedSpans += batch.length;
      else failed = r === 'spooled';
    }
    // 3. the current metrics snapshot, last: it supersedes every earlier one, so it must arrive after them
    if (wantMetrics() && !failed) {
      this.metrics.queueDepth(this.queue.length);
      const version = this.metrics.version;
      const r = await this.deliver('metrics', snapshotBody(), 0, o.deadline);
      // a snapshot that was spooled counts as sent too: the spool delivers it before any later one
      if (r === 'sent' || r === 'spooled') this.metricsSent = version;
      if (r === 'sent') this.stats.exportedMetricBatches++;
    }
    // status for other processes (tug telemetry status), written only when something happened
    if (this.stats.attempts + this.stats.droppedQueueFull + this.stats.droppedSpoolExpired !== before) this.writeState();
  }

  /** One batch: send with retries; on a retriable failure spool it. */
  private async deliver(signal: Signal, body: string, spans: number, deadline?: number): Promise<'sent' | 'spooled' | 'dropped'> {
    const entry: { signal: Signal; body: string; taken?: boolean } = { signal, body };
    this.inflight.push(entry);
    try {
      const r = await this.send(signal, body, deadline);
      if (r.ok) {
        this.stats.lastExportAt = new Date(nowMs()).toISOString();
        if (r.rejected) {
          this.stats.droppedRejected += r.rejected;
          this.metrics.dropped('rejected', r.rejected);
          this.fail(`the collector rejected ${r.rejected} ${signal === 'traces' ? 'span(s)' : 'data point(s)'}${r.note ? `: ${r.note}` : ''}`);
        }
        return 'sent';
      }
      this.fail(r.error);
      // spoolSync (shutdown) already wrote it
      if (entry.taken) return 'spooled';
      if (r.retriable && this.settings.spool.enabled) {
        this.spoolWrite(signal, body);
        return 'spooled';
      }
      if (r.retriable) {
        this.stats.droppedUnsent++;
        this.metrics.dropped('unsent', Math.max(1, spans));
        return 'spooled'; // stop this flush: the collector is unreachable
      }
      if (spans) {
        this.stats.droppedRejected += spans;
        this.metrics.dropped('rejected', spans);
      }
      return 'dropped';
    } finally {
      const i = this.inflight.indexOf(entry);
      if (i >= 0) this.inflight.splice(i, 1);
    }
  }

  private fail(msg: string): void {
    this.stats.lastError = redactSecrets(msg, Object.values(this.settings.headerValues)).slice(0, 300);
    this.stats.lastErrorAt = new Date(nowMs()).toISOString();
  }

  private urlFor(signal: Signal): string | undefined {
    return signal === 'traces' ? this.settings.url : this.settings.metricsUrl;
  }

  /** POST with retry and backoff. */
  async send(signal: Signal, body: string, deadline?: number, attempts?: number): Promise<SendResult> {
    const url = this.urlFor(signal);
    if (!url) return { ok: false, retriable: false, error: this.settings.endpointError ?? 'no collector endpoint is configured' };
    const { maxRetryAfterMs } = this.settings.retry;
    const maxAttempts = Math.min(attempts ?? this.settings.retry.maxAttempts, this.settings.retry.maxAttempts);
    let last: SendResult = { ok: false, retriable: true, error: 'not sent' };
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.closed && deadline === undefined) return { ok: false, retriable: true, error: last.ok ? 'shut down' : last.error };
      const remaining = deadline === undefined ? Infinity : deadline - nowMs();
      if (remaining <= 0) return { ok: false, retriable: true, error: last.ok ? 'deadline' : `${last.error} (shutdown deadline reached)` };
      this.stats.attempts++;
      let retryAfter: number | undefined;
      try {
        const r = await this.post(url, body, Math.min(this.settings.timeoutMs, remaining));
        if (r.status >= 200 && r.status < 300) return { ok: true, ...partialSuccess(r.text, signal) };
        const retriable = r.status === 429 || (r.status >= 500 && r.status <= 599 && r.status !== 501);
        last = { ok: false, retriable, error: r.status >= 300 && r.status < 400 ? `HTTP ${r.status} from ${displayUrl(url)}: redirects are not followed` : `HTTP ${r.status} from ${displayUrl(url)}` };
        if (!retriable) return last;
        retryAfter = parseRetryAfter(r.retryAfter);
      } catch (e) {
        const err = e as Error & { code?: string; cause?: { code?: string; message?: string } };
        // a refusal (SSRF guard, scheme): retrying cannot help
        if (e instanceof ToolError && !(e instanceof UnresolvedHostError)) return { ok: false, retriable: false, error: err.message };
        const why = err.name === 'TimeoutError' ? 'timed out' : err.name === 'AbortError' || this.stopCtl.signal.aborted ? 'aborted at shutdown' : (err.cause?.code ?? (typeof err.code === 'string' ? err.code : undefined) ?? err.cause?.message ?? err.message);
        last = { ok: false, retriable: true, error: `${displayUrl(url)}: ${why}` };
      }
      if (attempt === maxAttempts) break;
      if (retryAfter !== undefined && retryAfter > maxRetryAfterMs) {
        last = { ...last, error: `${(last as { error: string }).error} (Retry-After ${Math.round(retryAfter / 1000)} s is longer than retry.maxRetryAfterMs)` } as SendResult;
        break;
      }
      const delay = retryAfter ?? backoffMs(attempt, this.settings.retry, telemetryTestHooks().random ?? Math.random);
      if (deadline !== undefined && nowMs() + delay >= deadline) break;
      await sleep(delay, deadline === undefined ? this.wakeCtl.signal : undefined);
    }
    return last;
  }

  /** One HTTPS request through the hardened web client (SSRF guard, pinned address, no redirects). */
  private async post(url: string, body: string, timeoutMs: number): Promise<{ status: number; text: string; retryAfter?: string }> {
    const u = new URL(url);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let pin: string | undefined;
    let proxy: URL | undefined;
    if (u.protocol === 'http:') {
      // checked again at send time: only loopback, only through the test hook
      if (!(isLoopbackHost(host) && telemetryTestHooks().allowInsecureLoopback)) throw new ToolError('plain http is refused; the collector must use https');
    } else if (u.protocol !== 'https:') {
      throw new ToolError(`unsupported scheme ${u.protocol}`);
    } else if (this.settings.allowPrivateNetwork) {
      pin = await intranetPin(host);
    } else {
      try {
        pin = await assertPublicUrl(u, []);
      } catch (e) {
        proxy = e instanceof UnresolvedHostError ? guardingProxyFor(u, this.webCfg ?? {}) : undefined;
        if (!proxy) throw e;
      }
    }
    const headers: Record<string, string> = { ...this.settings.headerValues, 'content-type': 'application/json', 'user-agent': `tugline/${TUGLINE_VERSION}` };
    return fetchText(url, { method: 'POST', headers, body, redirect: 'manual' }, this.stopCtl.signal, timeoutMs, pin, proxy);
  }

  private spoolWrite(signal: Signal, body: string): void {
    const s = this.settings.spool;
    const bytes = Buffer.byteLength(body);
    if (bytes > s.maxBytes) {
      this.stats.droppedSpoolFull++;
      this.metrics.dropped('spool_full');
      return;
    }
    try {
      const p = purgeSpool(this.homeDir, { maxAgeHours: s.maxAgeHours, maxBytes: s.maxBytes, reserve: bytes });
      this.countPurge(p);
      writePrivate(path.join(spoolDir(this.homeDir), `${signal}-${nowMs()}-${process.pid}-${(seq = (seq + 1) % 1e9)}.json`), body);
      this.stats.spooledBatches++;
    } catch (e) {
      this.stats.droppedSpoolFull++;
      this.metrics.dropped('spool_full');
      this.fail(`could not write the telemetry spool: ${(e as Error).message}`);
    }
  }

  private countPurge(p: { expired: number; overSize: number }): void {
    if (p.expired) (this.stats.droppedSpoolExpired += p.expired), this.metrics.dropped('spool_expired', p.expired);
    if (p.overSize) (this.stats.droppedSpoolFull += p.overSize), this.metrics.dropped('spool_full', p.overSize);
  }

  /** Retention now (start, timer). */
  purge(): void {
    try {
      this.countPurge(purgeSpool(this.homeDir, { maxAgeHours: this.settings.spool.maxAgeHours, maxBytes: this.settings.spool.maxBytes }));
    } catch {
      /* never breaks anything */
    }
  }

  /**
   * Send spooled batches, oldest first; stop at the first retriable failure (it goes back). True when nothing of
   * ours is left in front of newer data (a file another process holds right now is that process's to send).
   */
  private async drainSpool(deadline?: number, attempts?: number): Promise<boolean> {
    for (const e of listSpool(this.homeDir)) {
      if (deadline !== undefined && nowMs() >= deadline) return false;
      const claim = `${e.file}.claim-${process.pid}`;
      try {
        fs.renameSync(e.file, claim);
      } catch {
        continue; // another process has it
      }
      let body: string;
      try {
        body = fs.readFileSync(claim, 'utf8');
      } catch {
        continue;
      }
      const r = await this.send(e.signal, body, deadline, attempts);
      if (r.ok) {
        rm(claim);
        this.stats.drainedBatches++;
        this.stats.lastExportAt = new Date(nowMs()).toISOString();
        continue;
      }
      this.fail(r.error);
      if (r.retriable) {
        try {
          fs.renameSync(claim, e.file);
        } catch {
          /* purged meanwhile */
        }
        return false;
      }
      rm(claim); // the collector refuses it: it never will accept it
      this.stats.droppedRejected++;
      this.metrics.dropped('rejected');
    }
    return true;
  }

  writeState(): void {
    try {
      const st: TelemetryState = { ...this.stats, updatedAt: new Date(nowMs()).toISOString(), pid: process.pid, endpoint: displayUrl(this.settings.url), queueDepth: this.queue.length };
      writePrivate(stateFile(this.homeDir), JSON.stringify(st, null, 2));
    } catch {
      /* status is best effort */
    }
  }

  /** Flush with a deadline, then stop; anything still unsent is spooled. */
  async shutdown(deadlineMs = 2_000): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wakeCtl.abort();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const deadline = nowMs() + deadlineMs;
    const abort = setTimeout(() => this.stopCtl.abort(), deadlineMs + 50);
    abort.unref?.();
    try {
      await Promise.race([this.flush({ metrics: true, deadline }), new Promise((r) => setTimeout(r, deadlineMs + 100).unref?.())]);
    } finally {
      clearTimeout(abort);
      this.stopCtl.abort();
      this.spoolSync();
      this.writeState();
    }
  }

  /** Synchronous (process 'exit'): queued spans, in-flight batches and the last metrics go to the spool. */
  spoolSync(): void {
    if (!this.settings.spool.enabled) return;
    const bodies: { signal: Signal; body: string }[] = [];
    for (const e of this.inflight) {
      if (e.taken) continue;
      e.taken = true;
      bodies.push(e);
    }
    while (this.queue.length) bodies.push({ signal: 'traces', body: encodeTraces(this.resource, this.scope, this.queue.splice(0, this.settings.batch.maxSpans)) });
    if (this.settings.metrics && !this.metrics.empty && this.metrics.version !== this.metricsSent) {
      this.metricsSent = this.metrics.version;
      bodies.push({ signal: 'metrics', body: encodeMetrics(this.resource, this.scope, this.metrics.snapshot(), msToNano(this.metrics.startMs), msToNano(nowMs())) });
    }
    for (const b of bodies) this.spoolWrite(b.signal, b.body);
  }
}

let seq = 0;

function partialSuccess(text: string, signal: Signal): { rejected?: number; note?: string } {
  if (!text) return {};
  try {
    const j = JSON.parse(text);
    const p = j?.partialSuccess;
    const n = Number(signal === 'traces' ? p?.rejectedSpans : p?.rejectedDataPoints);
    return n > 0 ? { rejected: n, ...(typeof p?.errorMessage === 'string' ? { note: p.errorMessage.slice(0, 200) } : {}) } : {};
  } catch {
    return {};
  }
}

async function intranetPin(host: string): Promise<string | undefined> {
  const bad = (a: string) => new ToolError(`refusing to export telemetry to ${host}: ${a} is a loopback, link-local or metadata address`);
  if (net.isIP(host)) {
    if (forbiddenCollectorAddress(host)) throw bad(host);
    return undefined;
  }
  if (isLoopbackHost(host) || host.endsWith('.localhost')) throw bad(host);
  const addrs = (await dns.lookup(host, { all: true })).map((a) => a.address);
  if (!addrs.length) throw new Error(`${host} did not resolve`);
  const f = addrs.find(forbiddenCollectorAddress);
  if (f) throw bad(f);
  return addrs[0];
}

function machineId(): string | undefined {
  for (const f of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
    try {
      const v = fs.readFileSync(f, 'utf8').trim();
      if (/^[0-9a-f]{32}$/i.test(v)) return v;
    } catch {
      /* not here */
    }
  }
  return undefined;
}

const INSTANCE_ID = crypto.randomUUID();

/** service.name=tugline, service.version; host-level ids only with redaction.hostIds. */
export function resourceAttributes(s: ResolvedTelemetry): Record<string, unknown> {
  const a: Record<string, unknown> = {
    'service.name': s.serviceName,
    'service.version': TUGLINE_VERSION,
    'service.instance.id': INSTANCE_ID,
    'telemetry.sdk.name': 'tugline',
    'telemetry.sdk.language': 'nodejs',
    'telemetry.sdk.version': TUGLINE_VERSION,
    'process.runtime.name': 'nodejs',
    'process.runtime.version': process.versions.node,
    'os.type': process.platform === 'win32' ? 'windows' : process.platform,
  };
  if (s.redaction.hostIds) {
    a['host.name'] = os.hostname();
    a['host.arch'] = process.arch;
    const id = machineId();
    if (id) a['host.id'] = id;
  }
  return a;
}
