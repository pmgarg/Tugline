/**
 * v1.8 F032: member reports to the org's central audit endpoint.
 *
 * Every apply, refusal, tamper, expiry and fetch failure becomes a report:
 *
 *   { format: "tugline-org-report/1", org, memberId, memberKey, seq, nonce, time, event, reason,
 *     bundleVersion, bundleHash, appliedVersion, appliedHash, tuglineVersion, dropped, repeat?, signature }
 *
 * signed (Ed25519, `REPORT_CONTEXT + canonicalJson(report without signature)`) with this member's own key, generated
 * locally on first use (`<homeDir>/org/member-key.pem`, 0600; only its public half is ever sent). Reports carry no
 * secrets and no file contents: event names, versions, hashes, key ids and short reasons the client writes itself
 * (redacted and capped at 300 characters).
 *
 * Delivery: reports wait in a bounded on-disk queue (`audit-queue.json`, default 200 reports; when full, the oldest
 * fetch failure is dropped first, then the oldest report, and `dropped` counts them in every later report) and are
 * POSTed oldest first with retry and exponential backoff (1 min doubling to 1 h, with jitter); a report waiting for its
 * backoff does not hold back newer ones, and `seq` gives the server the order. A 4xx answer other than
 * 408/429 means the server refused the report: it is removed and recorded as the last delivery error, never retried
 * forever. A repeated identical fetch failure is folded into the queued one (`repeat`), so an offline member does not
 * flood the queue.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalJson, publicKeyFrom } from '../policy/remote.js';
import { redactSecrets } from '../util/text.js';
import { keyIdOf, publicKeyBase64 } from './bundle.js';
import { atomicWrite, orgDir, withFileLock } from './state.js';
import { orgRequest } from './transport.js';

export const REPORT_FORMAT = 'tugline-org-report/1';
const REPORT_CONTEXT = 'tugline org member report v1\n';
export const ORG_EVENTS = ['applied', 'refused', 'tamper', 'expired', 'fetch_failed'] as const;
export type OrgEvent = (typeof ORG_EVENTS)[number];
export const DEFAULT_QUEUE_MAX = 200;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;

export interface MemberReport {
  format: typeof REPORT_FORMAT;
  org: string;
  memberId: string;
  /** base64 of the member's raw 32-byte Ed25519 public key */
  memberKey: string;
  seq: number;
  nonce: string;
  time: string;
  event: OrgEvent;
  reason: string;
  bundleVersion: number | null;
  bundleHash: string | null;
  appliedVersion: number | null;
  appliedHash: string | null;
  tuglineVersion: string;
  /** reports this member dropped because its queue was full (total so far) */
  dropped: number;
  /** identical fetch failures folded into this one */
  repeat?: number;
  signature: string;
}

interface QueueItem {
  report: MemberReport;
  attempts: number;
  nextAt: number;
}
interface QueueFile {
  v: 1;
  seq: number;
  dropped: number;
  items: QueueItem[];
  /** one-shot notices already queued (an expiry or a tamper is reported once per bundle/state) */
  notified: Record<string, string>;
  lastDelivery?: { at: string; ok: boolean; error?: string };
}

export interface ReportTarget {
  org: string;
  memberId?: string;
  auditUrl?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

const queuePath = (homeDir: string) => path.join(orgDir(homeDir), 'audit-queue.json');
const keyPath = (homeDir: string) => path.join(orgDir(homeDir), 'member-key.pem');

/** This member's id: the managed `org.memberId`, else user@host. */
export function memberIdFor(t: { memberId?: string }): string {
  if (t.memberId) return t.memberId;
  let user = 'unknown';
  try {
    user = os.userInfo().username;
  } catch {
    /* no passwd entry */
  }
  return `${user}@${os.hostname()}`;
}

/** The member's signing key, created on first use (0600, exclusive create so two processes cannot both write one). */
export function memberKey(homeDir: string): { privateKey: crypto.KeyObject; publicKey: string; keyId: string } {
  const f = keyPath(homeDir);
  let pem: string | undefined;
  try {
    pem = fs.readFileSync(f, 'utf8');
  } catch {
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    const { privateKey } = crypto.generateKeyPairSync('ed25519');
    try {
      fs.writeFileSync(f, privateKey.export({ format: 'pem', type: 'pkcs8' }) as string, { flag: 'wx', mode: 0o600 });
    } catch {
      /* another process made it first */
    }
    pem = fs.readFileSync(f, 'utf8');
  }
  const privateKey = crypto.createPrivateKey(pem);
  return { privateKey, publicKey: publicKeyBase64(privateKey), keyId: keyIdOf(privateKey) };
}

function reportBytes(r: Omit<MemberReport, 'signature'> | MemberReport): Buffer {
  const { signature: _s, ...rest } = r as MemberReport;
  return Buffer.from(REPORT_CONTEXT + canonicalJson(rest));
}

function sign(r: Omit<MemberReport, 'signature'>, key: crypto.KeyObject): MemberReport {
  return { ...r, signature: crypto.sign(null, reportBytes(r), key).toString('base64') } as MemberReport;
}

/** Verify a member report: well-formed, and signed by `memberKey` (the key the server registered for that member, or the one it carries). */
export function verifyReport(r: unknown, registeredKey?: string): { ok: true; report: MemberReport } | { ok: false; reason: string } {
  const x = r as MemberReport;
  if (!x || typeof x !== 'object' || x.format !== REPORT_FORMAT) return { ok: false, reason: 'not a member report' };
  for (const k of ['org', 'memberId', 'memberKey', 'nonce', 'time', 'reason', 'signature', 'tuglineVersion'] as const) if (typeof x[k] !== 'string') return { ok: false, reason: `field ${k} missing` };
  if (!ORG_EVENTS.includes(x.event)) return { ok: false, reason: `unknown event ${JSON.stringify(x.event)}` };
  if (!Number.isSafeInteger(x.seq)) return { ok: false, reason: 'seq missing' };
  const allowed = new Set(['format', 'org', 'memberId', 'memberKey', 'seq', 'nonce', 'time', 'event', 'reason', 'bundleVersion', 'bundleHash', 'appliedVersion', 'appliedHash', 'tuglineVersion', 'dropped', 'repeat', 'signature']);
  const extra = Object.keys(x).filter((k) => !allowed.has(k));
  if (extra.length) return { ok: false, reason: `unknown field(s) ${extra.join(', ')}` };
  if (registeredKey !== undefined && registeredKey !== x.memberKey) return { ok: false, reason: 'signed with a key other than the one registered for this member' };
  try {
    if (!crypto.verify(null, reportBytes(x), publicKeyFrom(x.memberKey), Buffer.from(x.signature, 'base64'))) return { ok: false, reason: 'the report signature does not verify' };
  } catch (e) {
    return { ok: false, reason: `the report signature does not verify (${(e as Error).message})` };
  }
  return { ok: true, report: x };
}

function readQueue(homeDir: string): QueueFile {
  try {
    const q = JSON.parse(fs.readFileSync(queuePath(homeDir), 'utf8')) as QueueFile;
    if (q && q.v === 1 && Array.isArray(q.items)) return { ...q, notified: q.notified ?? {} };
  } catch {
    /* none yet, or damaged: start a new one (a damaged queue loses its reports; the next report says so via seq gaps) */
  }
  return { v: 1, seq: 0, dropped: 0, items: [], notified: {} };
}
function writeQueue(homeDir: string, q: QueueFile): void {
  atomicWrite(queuePath(homeDir), JSON.stringify(q));
}

/** A reason as it may leave the machine: credential-shaped text redacted, URL queries and user info removed, capped. */
export function cleanReason(s: string): string {
  return redactSecrets(String(s))
    // control, bidi and zero-width characters (terminal escapes, Trojan Source) from a hostile server never reach a terminal
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/(https?:\/\/)[^/\s@]*@/gi, '$1')
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1')
    .replace(/\s+/g, ' ')
    .slice(0, 300);
}

export interface ReportInput {
  event: OrgEvent;
  reason: string;
  bundleVersion?: number;
  bundleHash?: string;
  applied?: { version: number; hash: string };
  /** report this only once per key (e.g. `expired:<hash>`); later calls with the same key are no-ops */
  once?: string;
}

export function queueStats(homeDir: string): { pending: number; dropped: number; lastDelivery?: QueueFile['lastDelivery']; seq: number } {
  const q = readQueue(homeDir);
  return { pending: q.items.length, dropped: q.dropped, lastDelivery: q.lastDelivery, seq: q.seq };
}

/** Sign a report and add it to the bounded queue (synchronous: loadConfig reports a stored-bundle tamper or expiry this way). */
export function enqueueReport(t: ReportTarget, homeDir: string, ev: ReportInput, o: { max?: number; now?: Date; version?: string } = {}): MemberReport | undefined {
  const max = Math.max(1, o.max ?? DEFAULT_QUEUE_MAX);
  const key = memberKey(homeDir);
  return withFileLock(queuePath(homeDir), () => {
    const q = readQueue(homeDir);
    if (ev.once && q.notified[ev.once]) return undefined;
    const reason = cleanReason(ev.reason);
    const now = o.now ?? new Date();
    const last = q.items.at(-1);
    // an identical fetch failure is folded into the one still waiting
    if (ev.event === 'fetch_failed' && last && last.report.event === 'fetch_failed' && last.report.reason === reason && last.attempts === 0) {
      const { signature: _s, ...rest } = last.report;
      last.report = sign({ ...rest, repeat: (rest.repeat ?? 1) + 1 }, key.privateKey);
      writeQueue(homeDir, q);
      return last.report;
    }
    const report = sign(
      {
        format: REPORT_FORMAT,
        org: t.org,
        memberId: memberIdFor(t),
        memberKey: key.publicKey,
        seq: ++q.seq,
        nonce: crypto.randomBytes(16).toString('hex'),
        time: now.toISOString(),
        event: ev.event,
        reason,
        bundleVersion: ev.bundleVersion ?? null,
        bundleHash: ev.bundleHash ?? null,
        appliedVersion: ev.applied?.version ?? null,
        appliedHash: ev.applied?.hash ?? null,
        tuglineVersion: o.version ?? '0.0.0',
        dropped: q.dropped,
      },
      key.privateKey,
    );
    q.items.push({ report, attempts: 0, nextAt: 0 });
    while (q.items.length > max) {
      const i = q.items.findIndex((x) => x.report.event === 'fetch_failed');
      q.items.splice(i >= 0 && i < q.items.length - 1 ? i : 0, 1);
      q.dropped++;
    }
    if (ev.once) {
      q.notified[ev.once] = now.toISOString();
      // bounded too: the oldest one-shot markers go first
      const keys = Object.keys(q.notified).sort((x, y) => q.notified[x]!.localeCompare(q.notified[y]!));
      for (const k of keys.slice(0, Math.max(0, keys.length - 100))) delete q.notified[k];
    }
    writeQueue(homeDir, q);
    return report;
  });
}

export function backoffMs(attempts: number, rand = Math.random()): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
  return Math.round(base * (1 + 0.1 * rand));
}

/** POST the due reports, oldest first. Stops at the first transient failure (the endpoint is down; order is kept). */
export async function flushReports(t: ReportTarget, homeDir: string, o: { now?: () => number; signal?: AbortSignal } = {}): Promise<{ sent: number; failed: number; rejected: number; pending: number }> {
  const now = o.now ?? Date.now;
  let sent = 0;
  let failed = 0;
  let rejected = 0;
  if (!t.auditUrl) return { sent, failed, rejected, pending: readQueue(homeDir).items.length };
  const done = new Set<string>();
  for (;;) {
    const q = readQueue(homeDir);
    const item = q.items.find((x) => x.nextAt <= now() && !done.has(x.report.nonce));
    if (!item) return { sent, failed, rejected, pending: q.items.length };
    done.add(item.report.nonce);
    let outcome: 'ok' | 'reject' | 'retry';
    let error: string | undefined;
    try {
      const r = await orgRequest(t.auditUrl, { method: 'POST', headers: t.headers, body: JSON.stringify(item.report), timeoutMs: t.timeoutMs, maxBytes: 64 * 1024, signal: o.signal });
      outcome = r.status >= 200 && r.status < 300 ? 'ok' : r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429 ? 'reject' : 'retry';
      if (outcome !== 'ok') error = `HTTP ${r.status}`;
    } catch (e) {
      outcome = 'retry';
      error = cleanReason((e as Error).message);
    }
    withFileLock(queuePath(homeDir), () => {
      const cur = readQueue(homeDir);
      const i = cur.items.findIndex((x) => x.report.nonce === item.report.nonce);
      if (outcome === 'retry') {
        if (i >= 0) {
          cur.items[i]!.attempts++;
          cur.items[i]!.nextAt = now() + backoffMs(cur.items[i]!.attempts);
        }
      } else if (i >= 0) cur.items.splice(i, 1);
      cur.lastDelivery = { at: new Date(now()).toISOString(), ok: outcome === 'ok', ...(error ? { error: outcome === 'reject' ? `the audit endpoint refused a report (${error})` : error } : {}) };
      writeQueue(homeDir, cur);
    });
    if (outcome === 'ok') sent++;
    else if (outcome === 'reject') rejected++;
    else {
      failed++;
      return { sent, failed, rejected, pending: readQueue(homeDir).items.length };
    }
  }
}
