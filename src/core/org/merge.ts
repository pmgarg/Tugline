/**
 * v1.8 F032/F033: how an org bundle's settings become the managed layer. A bundle only ever TIGHTENS.
 *
 * Applied after every other layer (user, project, env, overrides, plugins) and after the machine's own managed policy
 * (the "floor"), so a member cannot override it, and it cannot loosen anything that is already in force: not the local
 * managed floor, and not the member's own stricter choice. Per setting:
 *
 *   permissionMode           a ceiling: a member mode not within it (plan < ask < acceptEdits | auto < yolo) becomes
 *                            "ask" ("plan" under a plan ceiling); runtime switches outside it are refused. A ceiling
 *                            other than yolo also forbids yolo, and one other than auto/yolo forbids auto
 *   disableAutoMode/Yolo     true only adds the ban; false is ignored (cannot lift a floor's ban)
 *   review                   the stricter of the member's and the bundle's (off < auto < always)
 *   approver.enabled         false turns the classifier approver off; true is ignored
 *   permissions.deny/ask/protectedPaths   added (union)
 *   permissions.allowOnly    a ceiling: allow rules not listed are dropped; nothing is ever added
 *   sandbox.required, shell.requireSandbox   true requires a sandbox (as managed forceSandbox: true); false is ignored
 *   sandbox.runner           a minimum strength (auto < landlock < bwrap = seatbelt < docker = podman); a weaker
 *                            runner than the one in force is ignored
 *   sandbox.network          the stricter (host < auto = proxy < none)
 *   sandbox.allowDomains, allowDomainsPreset, shell.allowlist   ceilings (intersection)
 *   sandbox.denyRead, readOnlyPaths   added (union with the defaults)
 *   sandbox.filesystem       "read-only" forces it; "workspace-write" is ignored
 *   shell.mode               "allowlist" forces it; "shell" is ignored
 *   shell.dockerNetwork      "none" forces it; "bridge" is ignored
 *
 * Ignored loosening values are reported: those below the local managed floor as violations (and in the audit event),
 * those below the member's own stricter setting as `kept` (shown by `tug org status`; the member chose more safety).
 */
import type { HarnessConfig } from '../config.js';
import type { ManagedPolicy } from '../policy/managed.js';
import { modeWithin } from '../permissions/authority.js';
import { DEFAULT_READ_ONLY_PATHS, requestedRunner, sandboxRequired, type RunnerName } from '../sandbox/settings.js';
import type { OrgPermissionMode, OrgSettings } from './bundle.js';

const RUNNER_STRENGTH: Record<string, number> = { none: 0, auto: 1, landlock: 2, bwrap: 3, seatbelt: 3, docker: 4, podman: 4 };
const NET_RANK: Record<string, number> = { host: 0, auto: 1, proxy: 1, none: 2 };
const REVIEW_RANK: Record<string, number> = { off: 0, auto: 1, always: 2 };
const SHELL_SANDBOX = new Set(['none', 'docker', 'auto', 'seatbelt', 'bwrap']);
const DEFAULT_PRESETS = ['npm', 'pypi', 'cargo', 'go', 'maven', 'github-releases'];

/** The managed-policy fields a bundle compiles to, so the existing runtime enforcement (mode switches, flags, approver) applies. */
export function policyAdditions(s: OrgSettings): ManagedPolicy {
  const ceiling = s.permissionMode;
  const required = s.sandbox?.required === true || s.shell?.requireSandbox === true;
  return {
    deny: s.permissions?.deny,
    protectedPaths: s.permissions?.protectedPaths,
    disableAutoMode: s.disableAutoMode === true || (ceiling !== undefined && ceiling !== 'auto' && ceiling !== 'yolo') || undefined,
    disableYoloMode: s.disableYoloMode === true || (ceiling !== undefined && ceiling !== 'yolo') || undefined,
    maxPermissionMode: ceiling,
    forceSandbox: required ? true : undefined,
  };
}

/** The forced-sandbox runner a managed floor names (forceSandbox "bwrap" …), if any. */
function floorRunner(floor: ManagedPolicy): string | undefined {
  return typeof floor.forceSandbox === 'string' ? floor.forceSandbox : undefined;
}

/**
 * Loosening values in a bundle that the local managed floor overrides (deterministic from the bundle and the managed
 * file, so a member reports the same thing at fetch time and at load time).
 */
export function floorClamps(s: OrgSettings, floor: ManagedPolicy): string[] {
  const out: string[] = [];
  const say = (key: string, v: unknown, why: string) => out.push(`${key} ${JSON.stringify(v)} ignored: ${why}`);
  const floorForbids = (m: string) => (floor.disableAutoMode && (m === 'auto' || m === 'yolo')) || (floor.disableYoloMode && m === 'yolo') || (floor.maxPermissionMode !== undefined && !modeWithin(m, floor.maxPermissionMode));
  if (s.permissionMode !== undefined && floorForbids(s.permissionMode)) say('permissionMode', s.permissionMode, 'the local managed policy allows only a stricter mode');
  if (s.disableAutoMode === false && floor.disableAutoMode) say('disableAutoMode', false, 'the local managed policy disables auto mode');
  if (s.disableYoloMode === false && (floor.disableYoloMode || floor.disableAutoMode)) say('disableYoloMode', false, 'the local managed policy disables yolo mode');
  if (s.review !== undefined && floor.review !== undefined && REVIEW_RANK[s.review]! < REVIEW_RANK[floor.review]!) say('review', s.review, `the local managed policy requires review "${floor.review}"`);
  if (s.approver?.enabled === true && floor.disableAutoMode) say('approver.enabled', true, 'the local managed policy disables the classifier approver');
  if (s.sandbox?.required === false && floor.forceSandbox) say('sandbox.required', false, 'the local managed policy requires a sandbox');
  if (s.shell?.requireSandbox === false && floor.forceSandbox) say('shell.requireSandbox', false, 'the local managed policy requires a sandbox');
  const fr = floorRunner(floor);
  if (s.sandbox?.runner !== undefined && fr && RUNNER_STRENGTH[s.sandbox.runner]! < RUNNER_STRENGTH[fr]!) say('sandbox.runner', s.sandbox.runner, `the local managed policy forces the stronger "${fr}" sandbox`);
  return out;
}

/** The mode a member falls back to when its mode is outside the ceiling. */
export function fallbackMode(ceiling: string): 'ask' | 'plan' {
  return modeWithin('ask', ceiling) ? 'ask' : 'plan';
}

export interface MergeReport {
  /** loosening values the member's own stricter settings override (informational) */
  kept: string[];
  /** what the bundle changed in this member's config (for `tug org status`) */
  changed: string[];
}

/** Apply a bundle's settings to a fully merged, floor-governed config, tightening only. Mutates `cfg`. */
export function applyOrgSettings(cfg: HarnessConfig, s: OrgSettings): MergeReport {
  const kept: string[] = [];
  const changed: string[] = [];
  const keep = (key: string, v: unknown, cur: unknown) => kept.push(`${key} ${JSON.stringify(v)} ignored: this member already has the stricter ${JSON.stringify(cur)}`);
  const union = (cur: string[] | undefined, add: string[] | undefined) => [...new Set([...(cur ?? []), ...(add ?? [])])];
  // ---- approval
  if (s.permissionMode !== undefined) {
    if (!modeWithin(cfg.permissionMode, s.permissionMode)) {
      changed.push(`permissionMode "${cfg.permissionMode}" → "${fallbackMode(s.permissionMode)}" (org ceiling "${s.permissionMode}")`);
      cfg.permissionMode = fallbackMode(s.permissionMode);
    }
  }
  if (s.review !== undefined) {
    const cur = (cfg.agent as { review?: string }).review ?? 'auto';
    if (REVIEW_RANK[s.review]! > (REVIEW_RANK[cur] ?? 1)) {
      (cfg.agent as { review?: string }).review = s.review;
      changed.push(`agent.review "${cur}" → "${s.review}"`);
    } else if (REVIEW_RANK[s.review]! < (REVIEW_RANK[cur] ?? 1)) keep('review', s.review, cur);
  }
  if (s.approver?.enabled === false) cfg.approver = { ...(cfg.approver ?? {}), enabled: false };
  else if (s.approver?.enabled === true && cfg.approver?.enabled !== true) keep('approver.enabled', true, cfg.approver?.enabled ?? false);
  const p = s.permissions;
  if (p?.deny) cfg.permissions.deny = union(cfg.permissions.deny, p.deny);
  if (p?.ask) cfg.permissions.ask = union(cfg.permissions.ask, p.ask);
  if (p?.protectedPaths) cfg.permissions.protectedPaths = union(cfg.permissions.protectedPaths, p.protectedPaths);
  if (p?.allowOnly) {
    const dropped = cfg.permissions.allow.filter((r) => !p.allowOnly!.includes(r));
    if (dropped.length) {
      cfg.permissions.allow = cfg.permissions.allow.filter((r) => p.allowOnly!.includes(r));
      changed.push(`permissions.allow: ${dropped.length} rule(s) not in the org's allowOnly list dropped`);
    }
  }
  // ---- sandbox
  const sb: Record<string, any> = { ...((cfg.sandbox as Record<string, unknown> | undefined) ?? {}) };
  const sh = s.shell;
  const ss = s.sandbox;
  const wantRequired = ss?.required === true || sh?.requireSandbox === true;
  if (wantRequired) {
    if (!sandboxRequired(cfg)) changed.push('sandbox required');
    sb.required = true;
    cfg.shell.requireSandbox = true;
  } else if ((ss?.required === false || sh?.requireSandbox === false) && sandboxRequired(cfg)) keep(ss?.required === false ? 'sandbox.required' : 'shell.requireSandbox', false, true);
  if (ss?.runner !== undefined) {
    const cur = requestedRunner({ shell: cfg.shell, sandbox: sb });
    // a required sandbox on "none" means the managed forceSandbox already picked "auto"; "none" is never kept over a runner
    if (RUNNER_STRENGTH[ss.runner]! > (RUNNER_STRENGTH[cur] ?? 0)) {
      sb.runner = ss.runner as RunnerName;
      delete sb.mode;
      if (SHELL_SANDBOX.has(ss.runner)) cfg.shell.sandbox = ss.runner as HarnessConfig['shell']['sandbox'];
      changed.push(`sandbox runner "${cur}" → "${ss.runner}"`);
    } else if (ss.runner !== cur) keep('sandbox.runner', ss.runner, cur);
  }
  if (ss?.network !== undefined) {
    const cur = typeof sb.network === 'string' ? sb.network : 'auto';
    if (NET_RANK[ss.network]! > (NET_RANK[cur] ?? 0)) {
      sb.network = ss.network;
      changed.push(`sandbox.network "${cur}" → "${ss.network}"`);
    } else if (NET_RANK[ss.network]! < (NET_RANK[cur] ?? 0)) keep('sandbox.network', ss.network, cur);
  }
  if (ss?.allowDomains) {
    const cur: string[] = Array.isArray(sb.allowDomains) ? sb.allowDomains : [];
    const next = cur.filter((d) => ss.allowDomains!.includes(d));
    if (next.length !== cur.length) changed.push(`sandbox.allowDomains: ${cur.length - next.length} host(s) outside the org list removed`);
    sb.allowDomains = next;
  }
  if (ss?.allowDomainsPreset) {
    const cur: string[] = Array.isArray(sb.allowDomainsPreset) ? sb.allowDomainsPreset : DEFAULT_PRESETS;
    const next = cur.filter((d) => ss.allowDomainsPreset!.includes(d));
    if (next.length !== cur.length) changed.push(`sandbox.allowDomainsPreset: ${cur.filter((d) => !next.includes(d)).join(', ')} removed`);
    sb.allowDomainsPreset = next;
  }
  if (ss?.denyRead) sb.denyRead = union(sb.denyRead, ss.denyRead);
  if (ss?.readOnlyPaths) sb.readOnlyPaths = union(Array.isArray(sb.readOnlyPaths) ? sb.readOnlyPaths : DEFAULT_READ_ONLY_PATHS, ss.readOnlyPaths);
  if (ss?.filesystem === 'read-only') {
    if (sb.filesystem !== 'read-only') changed.push('sandbox.filesystem → "read-only"');
    sb.filesystem = 'read-only';
  } else if (ss?.filesystem === 'workspace-write' && sb.filesystem === 'read-only') keep('sandbox.filesystem', 'workspace-write', 'read-only');
  cfg.sandbox = sb as HarnessConfig['sandbox'];
  // ---- shell
  if (sh?.mode === 'allowlist') {
    if (cfg.shell.mode !== 'allowlist') changed.push('shell.mode → "allowlist"');
    cfg.shell.mode = 'allowlist';
  } else if (sh?.mode === 'shell' && cfg.shell.mode === 'allowlist') keep('shell.mode', 'shell', 'allowlist');
  if (sh?.allowlist) {
    const next = cfg.shell.allowlist.filter((x) => sh.allowlist!.includes(x));
    if (next.length !== cfg.shell.allowlist.length) changed.push(`shell.allowlist: ${cfg.shell.allowlist.length - next.length} program(s) outside the org list removed`);
    cfg.shell.allowlist = next;
  }
  if (sh?.dockerNetwork === 'none') cfg.shell.dockerNetwork = 'none';
  else if (sh?.dockerNetwork === 'bridge' && cfg.shell.dockerNetwork === 'none') keep('shell.dockerNetwork', 'bridge', 'none');
  return { kept, changed };
}

/** The stricter of two mode ceilings (their meet in the partial order; "ask" when they are incomparable). */
export function stricterCeiling(a: string | undefined, b: string | undefined): OrgPermissionMode | undefined {
  if (a === undefined) return b as OrgPermissionMode | undefined;
  if (b === undefined) return a as OrgPermissionMode;
  if (modeWithin(a, b)) return a as OrgPermissionMode;
  if (modeWithin(b, a)) return b as OrgPermissionMode;
  return 'ask';
}
