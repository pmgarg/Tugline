/**
 * v1.8 T464 (the T431 backstop, round 2): does a child agent's command sandbox only NARROW its parent's?
 *
 * spawnChild derives a child's config from its parent's and only ever narrows it; this is the fail-closed check
 * after the child is built (a regression in the narrowing, or a tampered config, must not start a child that may do
 * more than its parent). Every sandbox and shell security setting is compared with an order of its own; a child that
 * is wider on any of them is refused. The orders (child must be at most the parent):
 *
 *   runner            strength none < auto < landlock < bwrap = seatbelt < docker = podman (config.ts's project clamp
 *                     order), both as configured (sandbox.runner / sandbox.mode / shell.sandbox) and as it resolves on
 *                     this machine ("auto" may be bwrap, Landlock or nothing)
 *   required          a sandbox the parent requires (sandbox.require / required, shell.requireSandbox) stays required
 *   filesystem        read-only < workspace-write
 *   allowWrite        every directory the child's sandbox makes writable is one of the parent's or inside one (real paths)
 *   readOnlyPaths     the child keeps every path the parent keeps read-only
 *   denyRead          the child hides every store the parent hides (sandbox.denyRead minus sandbox.allowRead, resolved)
 *   write scope       a parent confined to a write scope (writeScopeOf) has a child confined to globs inside it
 *   unixSockets       deny < allow
 *   upstreamProxy     the same upstream proxy; upstreamConnect "address" (the default) < "name"
 *   session           a parent in a session container keeps its child there
 *   seatbelt          restrictive < permissive; macosSeatbelt kept on; landlock.maxAbi not lowered (unset = no cap)
 *   shell             processLifetime session < off; dockerNetwork none < bridge; mode allowlist < shell (and the
 *                     allowlist a subset); scrubEnv a superset
 *
 *   protectedPaths    the child keeps every permissions.protectedPaths entry of the parent's config (bwrap, Landlock and
 *                     Seatbelt mount them read-only from the CONFIG, not from the policy: T464 round 3)
 *   host lists        sandbox.allowDomains (resolved, with its preset), web.allowHosts (web_fetch and the browser's SSRF
 *                     allow list) and browser.attachedAllowDomains: every child entry is covered by one parent entry,
 *                     host AND port (a host without a port is every port: wider than host:443; `*` only under `*`)
 *
 * The network mode (sandbox.network) and the policy's writable directories are compared by the caller (T431).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessConfig } from '../config.js';
import { globWithin } from '../permissions/authority.js';
import { sandboxConfig, selectRunner, type SandboxConfig } from './index.js';
import { denyReadPaths, expandTilde, requestedRunner, sandboxRequired, within, type RunnerName } from './settings.js';
import { writeScopeOf } from './writeScope.js';
import { hostEntryWithin } from './proxy.js';

export { hostEntryWithin };

/** The entries of `child` no entry of `parent` covers (hostEntryWithin). */
function widerHosts(parent: readonly string[] | undefined, child: readonly string[] | undefined, apexWildcard = false): string[] {
  return (child ?? []).filter((e) => !hostEntryWithin(e, parent ?? [], apexWildcard));
}

/** Runner strength (config.ts RUNNER_STRENGTH): "auto" may fall back to none; Landlock has no PID namespace or kernel protected paths. */
const STRENGTH: Record<string, number> = { none: 0, auto: 1, landlock: 2, bwrap: 3, seatbelt: 3, docker: 4, podman: 4 };

function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

/** What a config's commands run under on this machine (selectRunner), or undefined when it cannot be worked out. */
function effectiveRunner(cfg: HarnessConfig): string | undefined {
  try {
    return selectRunner(cfg).kind;
  } catch {
    return undefined;
  }
}

/**
 * The ways `child`'s command sandbox is wider than `parent`'s (empty: it only narrows). `effective` is injectable
 * for tests (default: selectRunner on this machine).
 */
export function sandboxWidenings(parent: HarnessConfig, child: HarnessConfig, effective: (cfg: HarnessConfig) => string | undefined = effectiveRunner): string[] {
  const out: string[] = [];
  let p: SandboxConfig;
  let c: SandboxConfig;
  try {
    p = sandboxConfig(parent);
  } catch {
    return out; // the parent's own settings are invalid: its commands are refused anyway
  }
  try {
    c = sandboxConfig(child);
  } catch (e) {
    return [`the child sandbox settings are invalid (${(e as Error).message})`];
  }
  // runner, as configured and as it resolves here
  const pr: RunnerName = requestedRunner(parent);
  const cr: RunnerName = requestedRunner(child);
  if ((STRENGTH[cr] ?? -1) < (STRENGTH[pr] ?? 0)) out.push(`sandbox runner "${cr}" where the parent has "${pr}"`);
  else {
    const pe = effective(parent);
    const ce = effective(child);
    if (pe !== undefined && (ce === undefined || (STRENGTH[ce] ?? -1) < (STRENGTH[pe] ?? 0))) out.push(`sandbox runner ${ce ?? 'unknown'} here where the parent's is ${pe}`);
  }
  if (sandboxRequired(parent) && !sandboxRequired(child)) out.push('the sandbox is not required where the parent requires it');
  if (p.filesystem === 'read-only' && c.filesystem !== 'read-only') out.push(`sandbox.filesystem ${c.filesystem} where the parent's workspace is read-only`);
  // writable directories: each inside one of the parent's (missing ones resolve as written)
  const abs = (d: string) => realOr(expandTilde(d));
  const pw = p.allowWrite.map(abs);
  const extra = c.allowWrite.filter((d) => !pw.some((q) => within(abs(d), q)));
  if (extra.length) out.push(`sandbox.allowWrite directories the parent may not write: ${extra.join(', ')}`);
  const lost = (mine: string[], theirs: string[]) => mine.filter((x) => !theirs.includes(x));
  // T464 round 3: the sandbox wrappers mount the config's protected paths read-only
  const pp = lost(parent.permissions?.protectedPaths ?? [], child.permissions?.protectedPaths ?? []);
  if (pp.length) out.push(`protected paths the child's sandbox would make writable: ${pp.join(', ')}`);
  // T431/T464 round 3: every host list, host and port
  const nd = widerHosts(p.allowDomains, c.allowDomains);
  if (nd.length) out.push(`network domains the parent may not reach: ${nd.join(', ')}`);
  const wh = widerHosts(parent.web?.allowHosts, child.web?.allowHosts, true);
  if (wh.length) out.push(`web.allowHosts private hosts the parent's web_fetch may not reach: ${wh.join(', ')}`);
  const bh = widerHosts(parent.browser?.attachedAllowDomains, child.browser?.attachedAllowDomains, true);
  if (bh.length) out.push(`browser.attachedAllowDomains sites the parent's browser may not visit: ${bh.join(', ')}`);
  const ro = lost(p.readOnlyPaths, c.readOnlyPaths);
  if (ro.length) out.push(`read-only paths the child's sandbox would make writable: ${ro.join(', ')}`);
  const dr = lost(denyReadPaths(parent), denyReadPaths(child));
  if (dr.length) out.push(`credential stores the child's sandbox would let commands read: ${dr.join(', ')}`);
  // the parent's write scope (T432) carries over, never wider
  const ps = writeScopeOf(parent)?.globs;
  if (ps) {
    const cs = writeScopeOf(child)?.globs;
    if (!cs) out.push(`the parent's commands may only write ${ps.join(', ') || 'nothing'}, the child's the whole workspace`);
    else {
      const wider = cs.filter((g) => !globWithin(g, ps));
      if (wider.length) out.push(`write scope ${wider.join(', ')} outside the parent's (${ps.join(', ') || 'nothing'})`);
    }
  }
  if ((p.unixSockets ?? 'deny') === 'deny' && c.unixSockets === 'allow') out.push('unix sockets allowed where the parent denies them');
  if (c.upstreamProxy !== p.upstreamProxy) out.push(`upstream proxy ${JSON.stringify(c.upstreamProxy)} where the parent uses ${JSON.stringify(p.upstreamProxy)}`);
  if ((p.upstreamConnect ?? 'address') === 'address' && c.upstreamConnect === 'name') out.push('the upstream proxy is sent host names where the parent sends checked addresses');
  if (p.session === 'container' && c.session !== 'container') out.push('the parent runs in a session container, the child would not');
  if (p.seatbelt === 'restrictive' && c.seatbelt !== 'restrictive') out.push('the permissive Seatbelt profile where the parent runs the restrictive one');
  if (p.macosSeatbelt === true && c.macosSeatbelt !== true) out.push('sandbox.macosSeatbelt off where the parent has it on');
  const pa = p.landlock?.maxAbi;
  const ca = c.landlock?.maxAbi;
  if (ca !== undefined && (pa === undefined || ca < pa)) out.push(`landlock.maxAbi ${ca} where the parent's is ${pa ?? 'not capped'}`);
  // shell settings that are part of the sandbox
  const psh = parent.shell;
  const csh = child.shell;
  if (psh.processLifetime !== 'off' && csh.processLifetime === 'off') out.push('commands may outlive the session (shell.processLifetime off)');
  if (psh.dockerNetwork === 'none' && csh.dockerNetwork !== 'none') out.push(`container commands get network ${String(csh.dockerNetwork)} where the parent's have none`);
  if (psh.mode === 'allowlist') {
    if (csh.mode !== 'allowlist') out.push(`shell.mode ${String(csh.mode)} where the parent runs allowlisted programs only`);
    else {
      const more = (csh.allowlist ?? []).filter((x) => !(psh.allowlist ?? []).includes(x));
      if (more.length) out.push(`allowlisted programs the parent may not run: ${more.join(', ')}`);
    }
  }
  const unscrubbed = (psh.scrubEnv ?? []).filter((x) => !(csh.scrubEnv ?? []).includes(x));
  if (unscrubbed.length) out.push(`environment variables the child would not scrub: ${unscrubbed.join(', ')}`);
  return out;
}
