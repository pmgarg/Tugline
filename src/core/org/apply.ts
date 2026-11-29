/**
 * v1.8 F032/F033: the org bundle as the managed layer at load time (synchronous; called by applyGovernance), what
 * `tug doctor`, `tug org status` and VS Code show about it, and the runtime side (periodic fetch, live tightening).
 *
 * At load: the last good bundle is read from the state and re-verified against the pinned keys and the high-water mark
 * (editing the stored copy gains nothing). Fail closed:
 *   - no good bundle and `org.requireBundle` (the default): Tugline refuses to start; `tug` fetches first, so this
 *     means the endpoint was unreachable and nothing was ever accepted (or the stored copy was tampered with);
 *   - a bundle was accepted before (a high-water mark exists) but none verifies now: refused whatever requireBundle
 *     says, so deleting or editing the state never silently falls back to the looser local config;
 *   - the bundle in force has EXPIRED (no newer one could be fetched): its restrictions stay in force, a warning is
 *     shown on every start and an `expired` event is reported once. An expiry only ever stops a bundle from being
 *     accepted; it never lifts restrictions already applied.
 */
import fs from 'node:fs';
import { registerAgentExtension } from '../agent/extensions.js';
import type { HarnessConfig } from '../config.js';
import type { ManagedPolicy } from '../policy/managed.js';
import { keyIdOf, isExpired, type OrgBundle } from './bundle.js';
import { enqueueReport, flushReports, queueStats } from './audit.js';
import { applyOrgSettings, fallbackMode, floorClamps, policyAdditions } from './merge.js';
import { refreshMs, type OrgPolicy } from './policy.js';
import { readHighWater, statePath, type OrgFetchRecord, type OrgRefusalRecord } from './state.js';
import { storedBundle, syncOrg, type SyncResult } from './sync.js';
import { modeWithin } from '../permissions/authority.js';

export class OrgBundleRequiredError extends Error {
  readonly code = 'org_bundle_required';
}

export interface OrgInfo {
  org: string;
  url: string;
  auditUrl?: string;
  keyIds: string[];
  memberId?: string;
  applied?: { version: number; hash: string; keyId: string; issuedAt: string; expiresAt: string; expired: boolean; appliedAt?: string };
  lastFetch?: OrgFetchRecord;
  lastRefusal?: OrgRefusalRecord;
  /** loosening values the local managed floor overrode (also in managed.violations) */
  floorClamps: string[];
  /** loosening values this member's own stricter settings override */
  kept: string[];
  /** what the bundle changed in this config */
  changed: string[];
  problems: string[];
}

/** The org bundle in force for this config, before it is applied (applyGovernance applies it). */
export function loadOrgLayer(org: OrgPolicy, homeDir: string, floor: ManagedPolicy, o: { now?: Date; version?: string } = {}): { bundle?: OrgBundle; info: OrgInfo; additions?: ManagedPolicy; problems: string[] } {
  const now = o.now ?? new Date();
  const keyIds = org.publicKeys.map((k) => keyIdOf(k));
  const stored = storedBundle(org, homeDir, now);
  const target = { org: org.id, memberId: org.memberId, auditUrl: org.auditUrl, headers: org.headers, timeoutMs: org.timeoutMs };
  const problems: string[] = [];
  const info: OrgInfo = { org: org.id, url: org.url, auditUrl: org.auditUrl, keyIds, memberId: org.memberId, lastFetch: stored.state?.lastFetch, lastRefusal: stored.state?.lastRefusal, floorClamps: [], kept: [], changed: [], problems };
  const queue = (ev: Parameters<typeof enqueueReport>[2]) => {
    try {
      enqueueReport(target, homeDir, ev, { now, version: o.version });
    } catch (e) {
      problems.push(`org audit report could not be queued: ${(e as Error).message}`);
    }
  };
  if (stored.problem) {
    problems.push(`org bundle: ${stored.problem}`);
    queue({ event: 'tamper', reason: stored.problem, once: `tamper:${stored.problem}:${stored.state?.hash ?? ''}` });
  }
  const b = stored.bundle;
  if (!b) {
    const hwm = readHighWater(homeDir, org.id, org.highWaterFile);
    const why = stored.problem ? `the stored org bundle is not usable (${stored.problem})` : 'no org config bundle has been accepted yet';
    if (hwm.version > 0 || stored.problem) throw new OrgBundleRequiredError(`org "${org.id}": ${why}, and a bundle (v${Math.max(hwm.version, stored.state?.highestVersion ?? 0)}) was in force before; Tugline will not fall back to the looser local config. Connect to ${org.url} so a valid bundle can be fetched (\`tug org sync\`), or ask your administrator.`);
    if (org.requireBundle !== false) throw new OrgBundleRequiredError(`org "${org.id}": ${why} and the managed policy requires one (org.requireBundle). Connect to ${org.url} so it can be fetched (\`tug org sync\`), or ask your administrator.`);
    problems.push(`org "${org.id}": ${why}; running on the local managed policy only (org.requireBundle is false)`);
    return { info, problems };
  }
  const expired = isExpired(b, now);
  info.applied = { version: b.version, hash: stored.hash!, keyId: b.keyId, issuedAt: b.issuedAt, expiresAt: b.expiresAt, expired, appliedAt: stored.state?.appliedAt };
  if (expired) {
    problems.push(`org bundle v${b.version} expired at ${b.expiresAt}; its restrictions stay in force until a newer bundle is fetched from ${org.url}`);
    queue({ event: 'expired', reason: `bundle v${b.version} in force expired at ${b.expiresAt}; restrictions kept`, bundleVersion: b.version, bundleHash: stored.hash, applied: { version: b.version, hash: stored.hash! }, once: `expired:${stored.hash}` });
  }
  info.floorClamps = floorClamps(b.settings, floor);
  return { bundle: b, info, additions: policyAdditions(b.settings), problems };
}

/** Apply the bundle's config-level settings after the managed policy (tighten only); fills info.kept / info.changed. */
export function applyOrgLayer(cfg: HarnessConfig, bundle: OrgBundle, info: OrgInfo): void {
  const r = applyOrgSettings(cfg, bundle.settings);
  info.kept = r.kept;
  info.changed = r.changed;
}

/** No bundle in force, the one in force expired, or a refusal since it was accepted (tug doctor and VS Code warn). */
export function orgNeedsAttention(info: OrgInfo): boolean {
  const a = info.applied;
  return !a || a.expired || (!!info.lastRefusal && (!a.appliedAt || Date.parse(info.lastRefusal.at) > Date.parse(a.appliedAt)));
}

/** One-line description (tug doctor, VS Code). */
export function describeOrg(info: OrgInfo | undefined): string {
  if (!info) return 'no org config (the managed policy has no org section)';
  const a = info.applied;
  const head = a ? `org "${info.org}" bundle v${a.version} (${a.hash.slice(0, 12)}, key ${a.keyId})${a.expired ? ` EXPIRED ${a.expiresAt}, restrictions kept` : `, expires ${a.expiresAt}`}` : `org "${info.org}": no bundle in force`;
  const fetch = info.lastFetch ? `; last fetch ${info.lastFetch.at} ${info.lastFetch.outcome}` : '; never fetched';
  const refusal = info.lastRefusal ? `; last refusal ${info.lastRefusal.at} ${info.lastRefusal.event}: ${info.lastRefusal.reason}` : '';
  return `${head}${fetch}${refusal}`;
}

/** Status lines for `tug org status` (no secrets: headers are never shown, keys by id only). */
export function orgStatusLines(info: OrgInfo | undefined, homeDir: string): string[] {
  if (!info) return ['no org config: the managed policy has no "org" section (it is set by your administrator in the managed file)'];
  const a = info.applied;
  const q = queueStats(homeDir);
  return [
    `org:            ${info.org}`,
    `endpoint:       ${info.url}`,
    `audit endpoint: ${info.auditUrl ?? '(none)'}`,
    `pinned keys:    ${info.keyIds.join(', ')}`,
    `member:         ${info.memberId ?? '(user@host)'}`,
    a ? `applied:        v${a.version} hash ${a.hash} key ${a.keyId}, issued ${a.issuedAt}, ${a.expired ? `EXPIRED ${a.expiresAt} (restrictions kept)` : `expires ${a.expiresAt}`}${a.appliedAt ? `, accepted ${a.appliedAt}` : ''}` : 'applied:        none',
    `last fetch:     ${info.lastFetch ? `${info.lastFetch.at} ${info.lastFetch.outcome}${info.lastFetch.error ? ` (${info.lastFetch.error})` : ''}` : 'never'}`,
    `last refusal:   ${info.lastRefusal ? `${info.lastRefusal.at} ${info.lastRefusal.event}${info.lastRefusal.version !== undefined ? ` v${info.lastRefusal.version}` : ''}: ${info.lastRefusal.reason}` : 'none'}`,
    `audit queue:    ${q.pending} pending, ${q.dropped} dropped${q.lastDelivery ? `; last delivery ${q.lastDelivery.at} ${q.lastDelivery.ok ? 'ok' : `failed (${q.lastDelivery.error ?? 'error'})`}` : ''}`,
    ...info.floorClamps.map((c) => `floor:          ${c}`),
    ...info.kept.map((c) => `kept:           ${c}`),
    ...info.changed.map((c) => `changed:        ${c}`),
    ...info.problems.map((p) => `warning:        ${p}`),
  ];
}

// ------------------------------------------------------------ runtime: periodic fetch and live tightening

interface Runner {
  timer: ReturnType<typeof setInterval>;
  inflight?: Promise<SyncResult | undefined>;
  last?: SyncResult;
}
const runners = new Map<string, Runner>();
const seenState = new WeakMap<object, number>();

/** Sync now (one at a time per member home and org); errors become a fetch_failed result, never a throw. */
export function syncOnce(org: OrgPolicy, homeDir: string, floor: ManagedPolicy, version?: string): Promise<SyncResult | undefined> {
  const k = `${homeDir}\0${org.id}\0${org.url}`;
  const r = runners.get(k);
  if (r?.inflight) return r.inflight;
  const p = syncOrg(org, homeDir, { floor, version })
    .catch((e) => ({ outcome: 'fetch_failed' as const, reason: (e as Error).message }))
    .finally(() => {
      const cur = runners.get(k);
      if (cur) cur.inflight = undefined;
    });
  if (r) {
    r.inflight = p;
    void p.then((x) => (r.last = x));
  }
  return p;
}

/** Start the periodic fetch for this process (idempotent; the timer does not keep the process alive). */
export function startOrgSync(org: OrgPolicy, homeDir: string, floor: ManagedPolicy, version?: string): void {
  const k = `${homeDir}\0${org.id}\0${org.url}`;
  if (runners.has(k)) return;
  const timer = setInterval(() => void syncOnce(org, homeDir, floor, version), refreshMs(org));
  timer.unref?.();
  runners.set(k, { timer });
}

/** Tests and dispose: stop every periodic fetch. */
export function stopOrgSync(): void {
  for (const r of runners.values()) clearInterval(r.timer);
  runners.clear();
}

/**
 * Live tightening: a running session whose config was built from an older bundle takes the newer one at the next turn,
 * tightening only (its old restrictions stay until the next session, so a newer, looser bundle never loosens a
 * running session).
 */
export function tightenLive(cfg: HarnessConfig, bundle: OrgBundle, hash: string, agent: { policy?: { opts: { mode: string; allow: string[]; deny: string[]; ask?: string[]; protectedPaths: string[] } }; setMode?: (m: string) => void }): string[] {
  const m = cfg.managed;
  if (!m?.org) return [];
  const before = cfg.permissionMode;
  const add = policyAdditions(bundle.settings);
  // the runtime enforcement reads these managed fields (mode switches, flags, approver)
  m.policy.disableAutoMode = m.policy.disableAutoMode || add.disableAutoMode || undefined;
  m.policy.disableYoloMode = m.policy.disableYoloMode || add.disableYoloMode || undefined;
  if (add.maxPermissionMode) m.policy.maxPermissionMode = m.policy.maxPermissionMode && modeWithin(m.policy.maxPermissionMode, add.maxPermissionMode) ? m.policy.maxPermissionMode : add.maxPermissionMode;
  if (add.deny) m.policy.deny = [...new Set([...(m.policy.deny ?? []), ...add.deny])];
  if (add.forceSandbox) m.policy.forceSandbox = m.policy.forceSandbox || true;
  const r = applyOrgSettings(cfg, bundle.settings);
  if (add.deny) cfg.permissions.deny = [...new Set([...cfg.permissions.deny, ...add.deny])];
  if (add.protectedPaths) cfg.permissions.protectedPaths = [...new Set([...cfg.permissions.protectedPaths, ...add.protectedPaths])];
  if (add.disableAutoMode) cfg.approver = { ...(cfg.approver ?? {}), enabled: false };
  if (add.forceSandbox && cfg.shell.sandbox === 'none' && !(cfg.sandbox as { runner?: string } | undefined)?.runner) cfg.sandbox = { ...(cfg.sandbox ?? {}), runner: 'auto' } as HarnessConfig['sandbox'];
  const pol = agent.policy;
  if (pol) {
    pol.opts.deny = cfg.permissions.deny;
    pol.opts.ask = cfg.permissions.ask;
    pol.opts.allow = cfg.permissions.allow;
    pol.opts.protectedPaths = cfg.permissions.protectedPaths;
    const ceiling = m.policy.maxPermissionMode;
    const bad = (x: string) => (m.policy.disableAutoMode && (x === 'auto' || x === 'yolo')) || (m.policy.disableYoloMode && x === 'yolo') || (ceiling !== undefined && !modeWithin(x, ceiling));
    if (bad(pol.opts.mode)) {
      const to = ceiling ? fallbackMode(ceiling) : 'ask';
      if (agent.setMode) agent.setMode(to);
      else pol.opts.mode = to;
    }
  }
  m.org.applied = { version: bundle.version, hash, keyId: bundle.keyId, issuedAt: bundle.issuedAt, expiresAt: bundle.expiresAt, expired: isExpired(bundle) };
  m.org.changed = [...new Set([...m.org.changed, ...r.changed])];
  return [...r.changed, ...(before !== cfg.permissionMode ? [`permissionMode → ${cfg.permissionMode}`] : [])];
}

registerAgentExtension({
  id: 'org-config',
  onSessionStart(a) {
    const m = a.config.managed;
    if (a.depth !== 0 || !m?.org || !m.orgPolicy) return;
    startOrgSync(m.orgPolicy, a.config.homeDir, m.floor ?? {}, m.version);
    // a fetch now when the last one is older than the refresh interval (tug already fetched before loadConfig)
    const last = m.org.lastFetch ? Date.parse(m.org.lastFetch.at) : 0;
    if (Date.now() - last > refreshMs(m.orgPolicy)) void syncOnce(m.orgPolicy, a.config.homeDir, m.floor ?? {}, m.version);
    else if (m.orgPolicy.auditUrl) void flushReports({ org: m.orgPolicy.id, memberId: m.orgPolicy.memberId, auditUrl: m.orgPolicy.auditUrl, headers: m.orgPolicy.headers, timeoutMs: m.orgPolicy.timeoutMs }, a.config.homeDir).catch(() => undefined);
  },
  beforeTurn(a) {
    const m = a.config.managed;
    if (!m?.org || !m.orgPolicy) return;
    // only when the state file changed since this config last looked (a stat per turn, not a verify)
    let mtime = 0;
    try {
      mtime = fs.statSync(statePath(a.config.homeDir)).mtimeMs;
    } catch {
      return;
    }
    if (seenState.get(a.config) === mtime) return;
    seenState.set(a.config, mtime);
    const stored = storedBundle(m.orgPolicy, a.config.homeDir);
    if (!stored.bundle || stored.hash === m.org.applied?.hash) return;
    if (m.org.applied && stored.bundle.version < m.org.applied.version) return;
    const changes = tightenLive(a.config, stored.bundle, stored.hash!, a.agent as Parameters<typeof tightenLive>[3]);
    a.journal({ type: 'org_bundle', version: stored.bundle.version, hash: stored.hash, changes });
    a.notice('info', `org config: bundle v${stored.bundle.version} is now in force${changes.length ? ` (${changes.join('; ')})` : ''}`);
  },
});
