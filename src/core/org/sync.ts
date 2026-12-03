/**
 * v1.8 F032/F033: fetch, judge and persist the org bundle (asynchronous: on startup and periodically).
 *
 * The judgement, for a fetched document against the state (the last good bundle and the high-water mark):
 *
 *   not JSON, unsigned, unpinned key, wrong org, unknown or invalid settings, issued in the future   → refused
 *   signature does not match the content (altered after signing, forged with a pinned key id)        → tamper
 *   expired                                                                                           → expired
 *   version < highest accepted (replay of an older bundle, rollback)                                  → refused
 *   version = highest accepted, same hash                                                             → unchanged
 *   version = highest accepted, different hash                                                        → tamper
 *   network error, non-2xx, http://, redirect off-origin, oversized, timeout                          → fetch_failed
 *   otherwise                                                                                         → applied
 *
 * Every outcome but "unchanged" is reported to the audit endpoint (audit.ts). On any refusal the last good bundle
 * stays in force: nothing about it is changed but the recorded last fetch / last refusal.
 */
import { BundleRefusal, bundleHash, isExpired, MAX_BUNDLE_BYTES, verifyBundle, type OrgBundle } from './bundle.js';
import { cleanReason, enqueueReport, flushReports, type OrgEvent } from './audit.js';
import { floorClamps } from './merge.js';
import type { OrgPolicy } from './policy.js';
import { readHighWater, readState, withFileLock, writeHighWater, writeState, statePath, type OrgState } from './state.js';
import { orgRequest } from './transport.js';
import type { ManagedPolicy } from '../policy/managed.js';

export type SyncOutcome = 'applied' | 'unchanged' | 'refused' | 'tamper' | 'expired' | 'fetch_failed';

export interface SyncResult {
  outcome: SyncOutcome;
  reason: string;
  version?: number;
  hash?: string;
  /** the bundle in force after this sync */
  applied?: { version: number; hash: string };
  delivery?: { sent: number; failed: number; rejected: number; pending: number };
}

export interface SyncOptions {
  /** the machine's own managed policy (the floor), for the clamp report in the applied event */
  floor?: ManagedPolicy;
  now?: () => Date;
  /** deliver queued reports after the sync (default true) */
  flush?: boolean;
  version?: string;
  signal?: AbortSignal;
  /** tests: the queue bound */
  queueMax?: number;
}

/** The last good bundle, re-verified; undefined when there is none or it no longer verifies. */
export function storedBundle(org: OrgPolicy, homeDir: string, now = new Date()): { state?: OrgState; bundle?: OrgBundle; hash?: string; problem?: string } {
  const { state, corrupt } = readState(homeDir);
  if (corrupt) return { problem: corrupt };
  if (!state || state.org !== org.id || !state.bundle) return { state: state?.org === org.id ? state : undefined };
  try {
    const { bundle, hash } = verifyBundle(state.bundle, org.publicKeys, org.id, new Date(Math.max(now.getTime(), Date.parse(state.bundle.issuedAt) || 0)));
    const hwm = readHighWater(homeDir, org.id, org.highWaterFile);
    if (bundle.version < hwm.version) return { state, problem: `the stored bundle v${bundle.version} is older than v${hwm.version}, the highest accepted: the state was rolled back` };
    if (bundle.version === hwm.version && hwm.hash && hwm.hash !== hash) return { state, problem: `the stored bundle v${bundle.version} differs from the one accepted (hash ${hwm.hash.slice(0, 12)})` };
    return { state, bundle, hash };
  } catch (e) {
    return { state, problem: `the stored bundle no longer verifies: ${(e as Error).message}` };
  }
}

function recordOutcome(homeDir: string, org: OrgPolicy, now: Date, r: SyncResult, accept?: { bundle: OrgBundle; hash: string }): void {
  withFileLock(statePath(homeDir), () => {
    const prev = readState(homeDir).state;
    const base: OrgState = prev && prev.org === org.id ? prev : { v: 1, org: org.id, highestVersion: 0 };
    const at = now.toISOString();
    const next: OrgState = { ...base, lastFetch: { at, ok: r.outcome === 'applied' || r.outcome === 'unchanged', outcome: r.outcome, ...(r.outcome === 'fetch_failed' ? { error: r.reason } : {}) } };
    if (accept) {
      next.highestVersion = Math.max(base.highestVersion, accept.bundle.version);
      next.highestHash = accept.hash;
      next.bundle = accept.bundle;
      next.hash = accept.hash;
      next.appliedAt = at;
    } else if (r.outcome !== 'unchanged') next.lastRefusal = { at, event: r.outcome === 'applied' ? 'refused' : r.outcome, reason: r.reason, ...(r.version !== undefined ? { version: r.version } : {}), ...(r.hash ? { hash: r.hash } : {}) };
    writeState(homeDir, next);
    if (accept) writeHighWater(homeDir, org.id, accept.bundle.version, accept.hash, org.highWaterFile);
  });
}

/** Fetch the bundle once, judge it, persist the result, queue the audit report and deliver the queue. */
export async function syncOrg(org: OrgPolicy, homeDir: string, o: SyncOptions = {}): Promise<SyncResult> {
  const now = (o.now ?? (() => new Date()))();
  const stored = storedBundle(org, homeDir, now);
  const target = { org: org.id, memberId: org.memberId, auditUrl: org.auditUrl, headers: org.headers, timeoutMs: org.timeoutMs };
  const report = (event: OrgEvent, reason: string, extra: { bundleVersion?: number; bundleHash?: string; once?: string } = {}, applied = stored.bundle ? { version: stored.bundle.version, hash: stored.hash! } : undefined) =>
    enqueueReport(target, homeDir, { event, reason, applied, ...extra }, { max: o.queueMax, now, version: o.version });
  if (stored.problem) report('tamper', stored.problem, { once: `tamper:${stored.problem}:${stored.state?.hash ?? ''}` }, undefined);
  const hwm = readHighWater(homeDir, org.id, org.highWaterFile);
  const highest = Math.max(hwm.version, stored.bundle?.version ?? 0);
  const highestHash = stored.bundle?.version === highest ? stored.hash : hwm.version === highest ? hwm.hash : undefined;
  let result: SyncResult;
  let accept: { bundle: OrgBundle; hash: string } | undefined;
  judge: {
    let text: string;
    try {
      const r = await orgRequest(org.url, { method: 'GET', headers: org.headers, timeoutMs: org.timeoutMs, maxBytes: MAX_BUNDLE_BYTES, signal: o.signal });
      if (r.status !== 200) {
        result = { outcome: 'fetch_failed', reason: `the org endpoint answered HTTP ${r.status}` };
        break judge;
      }
      text = r.text;
    } catch (e) {
      result = { outcome: 'fetch_failed', reason: `fetching the org bundle failed: ${(e as Error).message}` };
      break judge;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      result = { outcome: 'refused', reason: 'the org endpoint did not return JSON' };
      break judge;
    }
    let v: { bundle: OrgBundle; hash: string };
    try {
      v = verifyBundle(doc, org.publicKeys, org.id, now);
    } catch (e) {
      if (!(e instanceof BundleRefusal)) throw e;
      result = { outcome: e.event, reason: e.message, version: e.version, hash: e.hash };
      break judge;
    }
    const { bundle, hash } = v;
    if (isExpired(bundle, now)) {
      result = { outcome: 'expired', reason: `bundle v${bundle.version} expired at ${bundle.expiresAt}`, version: bundle.version, hash };
      break judge;
    }
    if (bundle.version < highest) {
      result = { outcome: 'refused', reason: `bundle v${bundle.version} is older than v${highest}, the highest accepted (replay or rollback)`, version: bundle.version, hash };
      break judge;
    }
    if (bundle.version === highest && highestHash !== undefined && highestHash !== hash) {
      result = { outcome: 'tamper', reason: `bundle v${bundle.version} has a different hash (${hash.slice(0, 12)}) from the v${bundle.version} already accepted (${highestHash.slice(0, 12)})`, version: bundle.version, hash };
      break judge;
    }
    if (bundle.version === highest && stored.bundle && stored.hash === hash) {
      result = { outcome: 'unchanged', reason: `bundle v${bundle.version} is already in force`, version: bundle.version, hash };
      break judge;
    }
    accept = { bundle, hash: bundleHash(bundle) };
    const clamps = o.floor ? floorClamps(bundle.settings, o.floor) : [];
    result = { outcome: 'applied', reason: `bundle v${bundle.version} accepted${clamps.length ? `; kept at the local managed floor: ${clamps.map((c) => c.split(' ')[0]).join(', ')}` : ''}`, version: bundle.version, hash };
  }
  result.reason = cleanReason(result.reason);
  recordOutcome(homeDir, org, now, result, accept);
  result.applied = accept ? { version: accept.bundle.version, hash: accept.hash } : stored.bundle ? { version: stored.bundle.version, hash: stored.hash! } : undefined;
  // a server that keeps serving the same expired bundle is reported once, not at every refresh
  if (result.outcome !== 'unchanged') report(result.outcome, result.reason, { bundleVersion: result.version, bundleHash: result.hash, ...(result.outcome === 'expired' && result.hash ? { once: `served-expired:${result.hash}` } : {}) }, result.applied);
  if (o.flush !== false) result.delivery = await flushReports(target, homeDir, { signal: o.signal });
  return result;
}
