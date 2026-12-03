/**
 * OS sandbox for shell commands (SPEC C2, N30, N36).
 *
 * `sandbox.runner` (alias `sandbox.mode`, legacy `shell.sandbox`) selects the runner:
 *   auto     (default) on macOS Seatbelt once it is verified on this Mac (device check or sandbox.macosSeatbelt),
 *            otherwise none; on Linux bwrap, else Landlock (N36), else none with a visible warning (refused under
 *            sandbox.require)
 *   none     run on the host
 *   docker   throwaway container per command (tools/shell.ts)
 *   podman   the same with Podman (N36)
 *   bwrap    Linux bubblewrap: read-only root, writable workspace + cache dirs,
 *            private /tmp, no network namespace access except the allowlist proxy
 *   landlock Linux Landlock LSM + seccomp (landlock.ts): the fallback without user namespaces
 *   seatbelt macOS sandbox-exec with a generated SBPL profile (same policy)
 *
 * N36: every runner hides the credential stores (sandbox.denyRead: ~/.ssh, ~/.aws,
 * ~/.config/gh …, and the harness home) from reads, not only from writes.
 *
 * `shell.requireSandbox: true` (the default for scheduled, daemon and remote
 * runs, see markUnattended) fails closed when no sandbox is available.
 *
 * It plugs in through the S0.7 command-wrapper seam, so every process the
 * harness spawns for the model through `commandWrapperFor(cfg)` is wrapped.
 * Fail closed: an explicitly requested (or managed-forced) sandbox that is not
 * available makes commands fail with an explanation instead of running
 * unsandboxed.
 *
 * Network: with `sandbox.allowDomains` set, traffic goes through the allowlist
 * proxy (proxy.ts). bwrap gets a fresh network namespace whose only route out is
 * a tiny in-sandbox bridge (127.0.0.1:3128 → unix socket → proxy); Seatbelt may
 * only connect to the proxy's loopback port. Without allowDomains there is no
 * network at all (`sandbox.network: 'host'` opts out of network isolation).
 *
 * Honesty note: outside the credential stores the root stays readable (as in
 * Codex, Claude Code and Qwen Code); secrets elsewhere stay protected by env
 * scrubbing and the permission policy. The strict profile (strictSandboxFor,
 * remembered project commands) narrows reads under bwrap to the system and
 * toolchain directories (strictScope.ts).
 *
 * Unix sockets (T560): a read-only bind does not stop connect(2) on a socket.
 * The strict profile runs the command behind the socket guard (socketGuard.ts):
 * a seccomp filter refuses socket(AF_UNIX) (any path, anywhere); only the bridge,
 * outside the filter, reaches its own proxy socket. The normal sandbox with
 * unixSockets "deny" covers every host socket present at spawn with an empty
 * file (socketMaskArgs), so commands can still use sockets of their own
 * (Chromium needs one); with an isolated network the guard refuses non-IP
 * families (AF_VSOCK …) in both.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { setEffectiveRunnerHook, type HarnessConfig } from '../config.js';
import { registerCommandWrapper, setContainerReadOnlyHook, setExpectedRunnerHook, type CommandWrap, type SpawnSpec } from '../tools/shell.js';
import { registerAgentExtension } from '../agent/extensions.js';
import { DomainProxy, type ProxyLogEntry } from './proxy.js';
import { protectedSet, readOnlyRoots } from '../permissions/protectFs.js';
import { guardedGlobs, noteSandboxPlaceholder, reapSandboxPlaceholders, sandboxPlaceholderPaths, setGitConfigSandboxedHook, setPlaceholderBusyHook } from '../permissions/protect.js';
import { recordSecurityEvent } from '../permissions/audit.js';
import { DEFAULT_DENY_READ, DEFAULT_READ_ONLY_PATHS, RUNNERS, denyReadPaths, requestedRunner, realPathOf, runtimeSocketDirs, sandboxRequired, splitAround, within, type RunnerName, type UnixSocketPolicy } from './settings.js';
import { isolationOf, type WorktreeIsolation } from './isolation.js';
import { LANDLOCK_MIN_ABI, landlockProbe, landlockSpec, landlockSummary, makeScratch, type LandlockProbe } from './landlock.js';
import { writeScopeOf, resolveWriteScope, type ResolvedWriteScope } from './writeScope.js';
import { bwrapPath, hostUnixSockets, socketGuardArgv, socketGuardAvailable, type SocketGuardOptions } from './socketGuard.js';
import { STRICT_DENY_READ, scrubStrictEnv, strictScopePlan, type StrictScopeInput } from './strictScope.js';
export { hostUnixSockets, socketGuardAvailable, socketGuardFilter, resetSocketGuardCache } from './socketGuard.js';
export { scrubStrictEnv, strictHiddenRoots, strictToolchainBinds, STRICT_DENY_READ, STRICT_HOME_TOOLCHAIN } from './strictScope.js';
export { DEFAULT_DENY_READ, requestedRunner, runtimeSocketDirs, sandboxRequired } from './settings.js';
export { withWriteScope, writeScopeOf, resolveWriteScope, scopeTargets, expandBraces } from './writeScope.js';

/** v1.8 T432: the paths inside a read-only workspace that stay writable (an agent's write scope, see writeScope.ts). */
export interface WriteScopePaths {
  dirs: string[];
  files: string[];
}

export interface SandboxConfig {
  /** Hosts reachable through the proxy: "github.com", "*.npmjs.org", "*" (everything, but still via the proxy). */
  allowDomains: string[];
  /** N30: named host lists added to allowDomains (see DOMAIN_PRESETS), so package installs keep working. */
  allowDomainsPreset: string[];
  /** 'auto' = proxy when allowDomains is non-empty, else none. 'host' disables network isolation. */
  network: 'auto' | 'none' | 'proxy' | 'host';
  /** Extra writable directories (absolute or ~/…); missing ones are skipped. */
  allowWrite: string[];
  /** Workspace paths kept read-only inside the sandbox (persistence vectors and agent-control files). */
  readOnlyPaths: string[];
  /** Upstream proxy for allowed traffic: 'env' (the harness's own HTTPS_PROXY), 'none', or a URL. */
  upstreamProxy: string;
  /**
   * T263: what the sandbox proxy, the container sidecar and the browser egress guard send to that upstream proxy:
   * "address" (default) the address checked here (`CONNECT 93.184.216.34:443`), so it cannot resolve the name to
   * another one; "name" the host name, for corporate proxies that filter by name (they then resolve it again).
   */
  upstreamConnect?: 'address' | 'name';
  /** Set by managed policy (forceSandbox): never run unsandboxed. */
  required: boolean;
  /** N30 AC3: let `auto` use Seatbelt on macOS before the device check has recorded a pass. */
  macosSeatbelt?: boolean;
  /** N36: the runner (alias of shell.sandbox; `mode` is accepted as a synonym). */
  runner?: RunnerName;
  mode?: RunnerName;
  /** N36: never run a model command unsandboxed (alias of `required` / shell.requireSandbox). */
  require?: boolean;
  /** N36: 'container' runs the whole session in a container (`tug --container`). */
  session?: 'host' | 'container';
  /** N36: 'read-only' keeps the workspace read-only inside the sandbox too (Qwen parity). */
  filesystem: 'workspace-write' | 'read-only';
  /** N36: credential stores hidden from reads in every runner (~ is the home directory), IN ADDITION to the defaults. */
  denyRead: string[];
  /** N36 review finding 1: default credential stores the user lets commands read (user or managed scope only). */
  allowRead?: string[];
  /** N36: Landlock options. maxAbi caps the ABI used (to test the behaviour of older kernels). */
  landlock?: { maxAbi?: number };
  /**
   * WS17 review F2: unix sockets. "deny" (default): runtime socket dirs (/run, /var/run, $XDG_RUNTIME_DIR …) are
   * hidden (bwrap), socket(AF_UNIX) is refused (Landlock: it cannot hide a socket path), daemon sockets are denied
   * (Seatbelt). "allow" keeps the old behaviour (a command can reach host daemons, e.g. the Docker socket: host root).
   */
  unixSockets?: UnixSocketPolicy;
  /** N36: Seatbelt profile style: "permissive" (allow by default, deny writes; the default) or "restrictive" (deny by default). */
  seatbelt?: 'permissive' | 'restrictive';
  /** N36 SAC1: workspaces (absolute paths) whose project config may loosen sandbox and network settings. User scope only. */
  trustProjectConfig?: string[];
  /**
   * v1.8 (confirming review T560/T351/T569): set by strictSandboxFor for a command allowed on a remembered approval.
   * bwrap: outside the workspace only system and toolchain directories are readable (strictScope.ts), and unix
   * sockets are refused by the socket guard or the command is not run. Every runner: registry credentials are removed
   * from the environment (scrubStrictEnv). Only ever stricter, so a config that sets it gets the same.
   */
  profile?: 'strict';
}

/** N30: package registries (and GitHub release downloads, which many installers fetch binaries from). */
export const DOMAIN_PRESETS: Record<string, string[]> = {
  npm: ['registry.npmjs.org', 'registry.yarnpkg.com'],
  pypi: ['pypi.org', 'files.pythonhosted.org'],
  cargo: ['crates.io', 'index.crates.io', 'static.crates.io'],
  go: ['proxy.golang.org', 'sum.golang.org'],
  maven: ['repo.maven.apache.org', 'repo1.maven.org', 'plugins.gradle.org', 'services.gradle.org'],
  'github-releases': ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'],
  apt: ['deb.debian.org', 'security.debian.org', 'archive.ubuntu.com', 'security.ubuntu.com', 'ports.ubuntu.com'],
};
DOMAIN_PRESETS.crates = DOMAIN_PRESETS.cargo!;
DOMAIN_PRESETS.registries = [...new Set(['npm', 'pypi', 'cargo', 'go', 'maven', 'github-releases'].flatMap((k) => DOMAIN_PRESETS[k]!))];

export const DEFAULT_SANDBOX: SandboxConfig = {
  allowDomains: [],
  allowDomainsPreset: ['npm', 'pypi', 'cargo', 'go', 'maven', 'github-releases'],
  network: 'auto',
  allowWrite: ['~/.cache', '~/.npm', '~/.yarn', '~/.pnpm-store', '~/.cargo/registry', '~/go/pkg/mod', '~/.m2', '~/.gradle', '~/.nuget/packages'],
  // T334/T370: the root repository's other control files too (settings.ts DEFAULT_READ_ONLY_PATHS)
  readOnlyPaths: [...DEFAULT_READ_ONLY_PATHS],
  upstreamProxy: 'env',
  required: false,
  filesystem: 'workspace-write',
  denyRead: [],
};

declare module '../config.js' {
  interface HarnessConfigExtensions {
    /** SPEC C2 (WS3). Runner selection is shell.sandbox. */
    sandbox?: Partial<SandboxConfig>;
    /** Set by markUnattended (scheduled, daemon and remote runs): no human is there to answer, even if a UI is attached. */
    unattended?: boolean;
  }
  interface ShellConfigExtensions {
    /** N30: never run a model command unsandboxed (fail closed). Unset = false, except scheduled, daemon and remote runs (true). */
    requireSandbox?: boolean;
    /**
     * R1 (B): 'session' (default): commands cannot outlive the harness. Where bwrap works, an unsandboxed command runs in
     * its own PID namespace (`bwrap --dev-bind / / --unshare-pid --die-with-parent`, no filesystem or network
     * restriction), so whatever it leaves running dies when it exits; and every background job of a session, including
     * `persist: true`, ends with the session. 'off': no lifetime wrapper, and `persist: true` jobs outlive the session (D5).
     */
    processLifetime?: 'session' | 'off';
  }
}

/** The effective sandbox settings: defaults, then config; presets are expanded into allowDomains. */
export function sandboxConfig(cfg: HarnessConfig): SandboxConfig {
  const sb = { ...DEFAULT_SANDBOX, ...(cfg.sandbox ?? {}) };
  const unknown = sb.allowDomainsPreset.filter((p) => !DOMAIN_PRESETS[p]);
  if (unknown.length) throw new Error(`unknown sandbox.allowDomainsPreset ${unknown.join(', ')} (known: ${Object.keys(DOMAIN_PRESETS).join(', ')})`);
  const preset = sb.allowDomainsPreset.flatMap((p) => DOMAIN_PRESETS[p]!);
  if (sb.filesystem !== 'workspace-write' && sb.filesystem !== 'read-only') throw new Error(`invalid sandbox.filesystem "${String(sb.filesystem)}" (workspace-write | read-only)`);
  const runner = requestedRunner(cfg);
  if (!RUNNERS.includes(runner)) throw new Error(`unknown sandbox runner "${runner}" (known: ${RUNNERS.join(', ')})`);
  return { ...sb, allowDomains: [...new Set([...sb.allowDomains, ...preset])], required: sandboxRequired(cfg) };
}

/** Scheduled, daemon and remote runs have nobody watching: require a sandbox unless the user explicitly said otherwise. */
export function markUnattended(cfg: HarnessConfig): HarnessConfig {
  // a copy: merged configs share nested objects with their base
  return { ...cfg, unattended: true, shell: cfg.shell.requireSandbox === undefined ? { ...cfg.shell, requireSandbox: true } : cfg.shell };
}

/** R1 (B): is the process-lifetime wrapper in force for unsandboxed commands of this config? */
export function processLifetimeEnforced(cfg: HarnessConfig, avail: () => boolean = lifetimeAvailable): boolean {
  return cfg.shell.processLifetime !== 'off' && avail();
}

let lifetimeOk: boolean | undefined;
/** bwrap with a PID namespace and nothing else works on this machine (smoke-tested once; user namespaces may be off). */
export function lifetimeAvailable(): boolean {
  if (lifetimeOk === undefined) lifetimeOk = process.platform === 'linux' && onPath('bwrap') && spawnSync('bwrap', lifetimeArgs({ file: '/bin/true', args: [], cwd: '/', env: {} }), { stdio: 'ignore', timeout: 5000 }).status === 0;
  return lifetimeOk;
}

/**
 * The lifetime wrapper's bwrap arguments: no filesystem or network change, only a PID namespace tied to the harness.
 * No `--chdir`: bwrap keeps the spawn's working directory, so a wrapper that runs later and changes `cwd` still applies.
 */
export function lifetimeArgs(spec: SpawnSpec): string[] {
  return ['--dev-bind', '/', '/', '--unshare-pid', '--die-with-parent', '--', spec.file, ...spec.args];
}

export interface SandboxStatus {
  /** the runner as configured (sandbox.runner / shell.sandbox) */
  requested: string;
  /** what commands actually run under */
  runner: RunnerKind;
  network: 'none' | 'proxy' | 'host';
  /** hosts reachable through the proxy (network 'proxy') */
  allowDomains: string[];
  required: boolean;
  /** true when commands will be refused because a required sandbox is missing */
  refusing: boolean;
  /** why the requested sandbox is not in use */
  unavailable?: string;
  /** one line for banners, `tug doctor` and the VS Code status bar */
  summary: string;
  /** R1 (B): how commands are kept from outliving the harness: the sandbox's own PID namespace or reaper, the lifetime wrapper, or none */
  processLifetime: 'sandbox' | 'bwrap' | 'none';
  /** N36: credential stores hidden from reads (only those that exist are listed) */
  denyRead: string[];
  /** N36: the Landlock probe on Linux */
  landlock?: { ok: boolean; abi: number; reason?: string; summary: string };
  filesystem: 'workspace-write' | 'read-only';
  /** N36: why each fallback was or was not taken, for `tug sandbox status` */
  chain: string[];
}

/** N30: the sandbox state for a config (for `tug doctor`, the CLI banner and the VS Code status). */
export function sandboxStatus(cfg: HarnessConfig, avail: (k: AvailKind) => boolean = runnerAvailable): SandboxStatus {
  const sb = sandboxConfig(cfg);
  const sel = selectRunner(cfg, avail);
  const net = networkMode(sb);
  const requested = requestedRunner(cfg);
  const explicit = EXPLICIT.has(requested);
  const ll = sel.kind === 'landlock' || (process.platform === 'linux' && (requested === 'auto' || requested === 'landlock')) ? landlockProbe() : undefined;
  const llNetRefuse = sel.kind === 'landlock' && net === 'proxy' && sb.required && Math.min(ll?.abi ?? 0, sb.landlock?.maxAbi ?? 99) < 4;
  // review finding 11: below ABI 3 truncate(2) is not controlled: the helper refuses (Qwen's floor)
  const llFloor = sel.kind === 'landlock' && Math.min(ll?.abi ?? 0, sb.landlock?.maxAbi ?? 99) < LANDLOCK_MIN_ABI;
  const refusing = (sel.kind === 'none' && (sb.required || (explicit && !!sel.unavailable))) || llNetRefuse || llFloor;
  const ro = sb.filesystem === 'read-only' ? 'workspace READ-ONLY' : 'workspace writable';
  let summary: string;
  if (sel.kind === 'docker' || sel.kind === 'podman') summary = `sandbox: ${sel.kind} container per command (${ro}, protected paths read-only, network ${cfg.shell.dockerNetwork === 'bridge' ? 'bridge' : 'off'}, host home not mounted)`;
  else if (llFloor) summary = `sandbox: landlock REFUSED: ABI ${Math.min(ll?.abi ?? 0, sb.landlock?.maxAbi ?? 99)} < ${LANDLOCK_MIN_ABI} (truncate(2) is not controlled): commands are refused`;
  else if (llNetRefuse) summary = `sandbox: landlock, but network not restricted by Landlock (ABI ${Math.min(ll?.abi ?? 0, sb.landlock?.maxAbi ?? 99)} < 4) and sandbox.require is set: network-needing commands are refused`;
  else if (sel.kind === 'landlock') summary = `sandbox: landlock (${ro}; ${landlockSummary(ll!, net, sb.landlock?.maxAbi, sb.unixSockets ?? 'deny')})`;
  else if (sel.kind !== 'none') summary = `sandbox: ${sel.kind} (${ro}, protected paths read-only; network ${net === 'proxy' ? `via proxy to ${sb.allowDomains.length} allowed hosts` : net === 'none' ? 'off' : 'unrestricted'}; credential stores unreadable)`;
  else if (refusing) summary = `sandbox: REQUIRED but unavailable (${sel.unavailable ?? 'the runner is none'}): commands are refused`;
  else summary = `sandbox: off: commands run UNSANDBOXED${sel.unavailable ? ` (${sel.unavailable})` : ''}`;
  const processLifetime = sel.kind === 'bwrap' || sel.kind === 'landlock' ? 'sandbox' : sel.kind === 'none' && !refusing && processLifetimeEnforced(cfg) ? 'bwrap' : 'none';
  if (processLifetime === 'bwrap') summary += '; commands cannot outlive the session (bwrap PID namespace)';
  const denyRead = denyReadPaths({ homeDir: cfg.homeDir, sandbox: sb }).filter((p) => fs.existsSync(p));
  return {
    requested,
    runner: sel.kind,
    network: net,
    allowDomains: sb.allowDomains,
    required: sb.required,
    refusing,
    unavailable: sel.unavailable,
    summary,
    processLifetime,
    denyRead: sel.kind === 'none' || sel.kind === 'docker' || sel.kind === 'podman' ? [] : denyRead,
    landlock: ll ? { ok: ll.ok, abi: ll.abi, reason: ll.reason, summary: landlockSummary(ll, net, sb.landlock?.maxAbi, sb.unixSockets ?? 'deny') } : undefined,
    filesystem: sb.filesystem,
    chain: sel.chain ?? [],
  };
}

export type RunnerKind = 'none' | 'docker' | 'podman' | 'seatbelt' | 'bwrap' | 'landlock';
export type AvailKind = 'seatbelt' | 'bwrap' | 'landlock' | 'docker' | 'podman';
/** Runners that are asked for by name: unavailable means refuse (fail closed), never a silent fallback. */
const EXPLICIT = new Set<string>(['bwrap', 'seatbelt', 'landlock', 'docker', 'podman']);

function onPath(bin: string): boolean {
  if (process.platform === 'win32') return false;
  const r = spawnSync('/bin/sh', ['-c', `command -v ${bin}`], { stdio: 'ignore' });
  return r.status === 0;
}

const availCache = new Map<string, boolean>();
/** Is this runner usable on this machine? (cached; bwrap and Landlock are smoke-tested because user namespaces or the LSM may be off) */
export function runnerAvailable(kind: AvailKind): boolean {
  if (availCache.has(kind)) return availCache.get(kind)!;
  let ok = false;
  if (kind === 'seatbelt') ok = process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec');
  else if (kind === 'landlock') ok = landlockProbe().ok;
  else if (kind === 'docker' || kind === 'podman') ok = onPath(kind) && spawnSync(kind, ['version'], { stdio: 'ignore', timeout: 10_000 }).status === 0;
  else if (process.platform === 'linux' && onPath('bwrap')) ok = spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--unshare-net', '--die-with-parent', '--', '/bin/true'], { stdio: 'ignore', timeout: 5000 }).status === 0;
  availCache.set(kind, ok);
  return ok;
}

/** Where the macOS device check (C2 AC3, scripts/device-checks/sandbox-macos.sh) records a pass. */
export function seatbeltPassMarker(cfg: HarnessConfig): string {
  return path.join(cfg.homeDir, 'device-checks', 'sandbox-macos.pass');
}

/**
 * N30 AC3: `auto` uses Seatbelt only once it is verified on this Mac, by the recorded device-check
 * pass or by `sandbox.macosSeatbelt: true`. An explicit `shell.sandbox: "seatbelt"` is always honoured.
 */
export function seatbeltVerified(cfg: HarnessConfig): boolean {
  if ((cfg.sandbox as { macosSeatbelt?: boolean } | undefined)?.macosSeatbelt === true) return true;
  return fs.existsSync(seatbeltPassMarker(cfg)) || fs.existsSync(path.join(os.homedir(), '.tugline', 'device-checks', 'sandbox-macos.pass'));
}

/** Which runner to use for this config, and why not the requested one if it is unavailable. */
export function selectRunner(cfg: HarnessConfig, avail: (k: AvailKind) => boolean = runnerAvailable, platform: NodeJS.Platform = process.platform): { kind: RunnerKind; unavailable?: string; chain?: string[] } {
  const want = requestedRunner(cfg);
  if (want === 'none') return { kind: 'none', chain: ['sandbox runner is "none" (the user turned the sandbox off)'] };
  // docker per command was always taken at its word (tools/shell.ts runs it; a missing daemon fails the command)
  if (want === 'docker') return { kind: 'docker' };
  if (want === 'podman') return avail('podman') ? { kind: 'podman' } : { kind: 'none', unavailable: 'podman is not installed or cannot run (podman version failed)' };
  if (want === 'auto') {
    const chain: string[] = [];
    if (platform === 'darwin' && avail('seatbelt')) {
      if (seatbeltVerified(cfg)) return { kind: 'seatbelt', chain: ['seatbelt: available and verified'] };
      const why = `Seatbelt is not yet verified on this Mac (run scripts/device-checks/sandbox-macos.sh, which records a pass in ${seatbeltPassMarker(cfg)}, or set sandbox.macosSeatbelt: true)`;
      return { kind: 'none', unavailable: why, chain: [`seatbelt: ${why}`] };
    }
    if (platform === 'linux') {
      // N36 fallback chain: bwrap → landlock → policy-only
      if (avail('bwrap')) return { kind: 'bwrap', chain: ['bwrap: available'] };
      chain.push(`bwrap: ${onPath('bwrap') ? 'installed but cannot create a sandbox (user namespaces disabled?)' : 'not installed'}`);
      if (avail('landlock')) return { kind: 'landlock', chain: [...chain, `landlock: available (ABI ${landlockProbe().abi})`] };
      chain.push(`landlock: ${landlockProbe().reason ?? 'not available'}`);
      return { kind: 'none', unavailable: `no OS sandbox available on linux (${chain.join('; ')}; install bubblewrap)`, chain };
    }
    return { kind: 'none', unavailable: `no OS sandbox available on ${platform}`, chain: [`no OS sandbox on ${platform}`] };
  }
  if (want === 'bwrap' || want === 'seatbelt') return avail(want) ? { kind: want } : { kind: 'none', unavailable: `${want} is not available on this machine` };
  if (want === 'landlock') {
    if (platform !== 'linux') return { kind: 'none', unavailable: `Landlock is Linux-only (this is ${platform})` };
    return avail('landlock') ? { kind: 'landlock', chain: [`landlock: forced (ABI ${landlockProbe().abi})`] } : { kind: 'none', unavailable: `Landlock is not available here: ${landlockProbe().reason ?? 'probe failed'}` };
  }
  return { kind: 'none', unavailable: `unknown sandbox runner "${String(want)}"` };
}

export function expandHome(p: string): string {
  return p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
}

/** T432/T435 round 3: the real path, also of a path that does not exist yet (its deepest existing ancestor's): settings.ts realPathOf */
function realOr(p: string): string {
  return realPathOf(p);
}

function networkMode(sb: SandboxConfig): 'none' | 'proxy' | 'host' {
  if (sb.network === 'auto') return sb.allowDomains.length ? 'proxy' : 'none';
  return sb.network;
}

function writableDirs(cfg: HarnessConfig, sb: SandboxConfig, o: { extras?: boolean } = {}): string[] {
  const dirs = [...sb.allowWrite.map(expandHome), ...(o.extras === false ? [] : cfg.permissions.additionalDirectories)];
  // T432/T435 round 3: real paths (Landlock, bwrap and Seatbelt alike), so the split around a read-only or scoped
  // workspace sees a directory that contains it through a symlink
  return [...new Set(dirs.map((d) => realOr(d)))];
}

/**
 * v1.8 T432: the write scope a config's commands get in workspace `ws` (undefined: none, or one that cannot be
 * narrowed, so the workspace stays writable and only the policy enforces it). A read-only workspace
 * (sandbox.filesystem) needs no scope: nothing in it is writable anyway.
 */
export function commandWriteScope(cfg: HarnessConfig, ws: string, sb: SandboxConfig = sandboxConfig(cfg)): (ResolvedWriteScope & { globs: string[] }) | undefined {
  if (sb.filesystem === 'read-only') return undefined;
  const s = writeScopeOf(cfg);
  if (!s) return undefined;
  const r = resolveWriteScope(ws, s.globs, s.root ?? ws);
  return r.narrowable ? { ...r, globs: s.globs } : undefined;
}

/**
 * T432: the extra writable directories that stay writable under a write scope: none inside the workspace unless
 * inside the scope (bwrap covers them with the read-only workspace anyway; Landlock and Seatbelt would grant them),
 * and with an empty scope (writeOnly []: the policy allows no path at all) no extra directory either, only caches.
 */
function scopedWritable(cfg: HarnessConfig, sb: SandboxConfig, ws: string, scope: WriteScopePaths & { globs: string[] }, keep: (w: string) => boolean): string[] {
  return writableDirs(cfg, sb, { extras: scope.globs.length > 0 })
    .filter(keep)
    .filter((w) => {
      const r = realOr(w);
      return !within(r, ws) || scope.dirs.some((d) => within(r, d));
    });
}

// ------------------------------------------------------------ bwrap

export const BRIDGE_PORT = 3128;
/** In-sandbox bridge: 127.0.0.1:PORT → the proxy's unix socket, then exec the command. */
export const BRIDGE_JS = `const net=require('net'),cp=require('child_process');const [sock,port,file,...args]=process.argv.slice(1);
const srv=net.createServer(c=>{const u=net.connect(sock);c.pipe(u);u.pipe(c);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy());});
srv.listen(Number(port),'127.0.0.1',()=>{const ch=cp.spawn(file,args,{stdio:'inherit'});
for(const s of ['SIGTERM','SIGINT','SIGHUP'])process.on(s,()=>ch.kill(s));
ch.on('error',e=>{process.stderr.write('sandbox: '+e.message+'\\n');process.exit(127);});
ch.on('exit',(code,sig)=>process.exit(code==null?128+((require('os').constants.signals||{})[sig]||9):code));});
srv.on('error',e=>{process.stderr.write('sandbox bridge: '+e.message+'\\n');process.exit(126);});`;

export interface HardenedBaseOptions {
  workspace: string;
  /** extra writable directories (bound if they exist) */
  writable?: string[];
  filesystem?: 'workspace-write' | 'read-only';
  /** credential stores to hide (already split around the workspace; see maskedPaths) */
  denyRead?: string[];
  /** hide the runtime socket directories (default true; false only with sandbox.unixSockets: "allow") */
  hideSockets?: boolean;
  /** keep the host's resolver configuration visible (network "host") */
  keepResolver?: boolean;
  /** tests only: the resolver files to keep (default: /etc/resolv.conf's target when it is inside a hidden dir) */
  resolverFiles?: string[];
  /**
   * v1.8 F024: an agent in its own worktree: these are bound read-only over every writable bind (the main checkout,
   * the board's worktree directory), then `rebind` (its own worktree and temp) writable again where they are inside one.
   */
  readOnlyOver?: string[];
  rebind?: string[];
  /**
   * v1.8 T432: an agent with a write scope (permissions.writeOnly): the workspace is bound READ-ONLY and only these
   * paths inside it (existing directories and files, real paths) are bound writable again, after the workspace and
   * the isolation binds (so isolation root ∩ write scope). Ignored with filesystem "read-only".
   */
  writeScope?: WriteScopePaths;
  /** v1.8 strict profile: the read-scope arguments (strictScopePlan(…).args: hide all but system and toolchain dirs) */
  strictArgs?: string[];
}

/**
 * T560 (confirming review): $TMPDIR when it is not under /tmp (which is a private tmpfs already): the other
 * sessions' and the normal sandbox's proxy sockets (oh-sbx-*), and other users of the temp directory, live there.
 * Not when it would hide the system or the home directory (a $TMPDIR of "/" or "$HOME").
 */
function privateTmpdir(): string | undefined {
  const t = realOr(os.tmpdir());
  if (within(t, realOr('/tmp')) || t === path.parse(t).root) return undefined;
  if (['/usr', '/etc', '/bin', '/lib', os.homedir()].some((e) => within(realOr(e), t))) return undefined;
  return fs.existsSync(t) ? t : undefined;
}

/** Files under /run that must stay readable when /run is hidden (the resolver configuration /etc/resolv.conf points at). */
function resolverFiles(): string[] {
  const out: string[] = [];
  try {
    const t = fs.realpathSync('/etc/resolv.conf');
    if (runtimeSocketDirs().some((d) => within(t, d))) out.push(t);
  } catch {
    /* none */
  }
  return out;
}

/**
 * The hardened bwrap base every sandbox in the harness shares (S1): the C2/N36 command sandbox, and child sandboxes
 * (WS17's goal verifier and external team members) through `childSandboxArgs`.
 *   - the root read-only, a private /dev, /proc and /tmp;
 *   - the workspace (read-write unless filesystem is read-only) and the writable caches;
 *   - credential stores hidden (empty read-only tmpfs over a directory, /dev/null over a file);
 *   - WS17 review F2: the runtime socket directories (/run, /var/run, $XDG_RUNTIME_DIR, LXD) hidden behind an empty
 *     tmpfs, so no host daemon socket (Docker, containerd, Podman …) can be connected to; only the resolver
 *     configuration is bound back, read-only, when the command has host networking.
 * Network namespace and the command are added by the caller.
 */
export function hardenedBwrapBase(o: HardenedBaseOptions): string[] {
  const a = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp'];
  const tmp = privateTmpdir();
  if (tmp) a.push('--tmpfs', tmp); // (the workspace, writable dirs and the own proxy dir inside it are bound after)
  if (o.hideSockets !== false) {
    const hidden: string[] = [];
    for (const d of runtimeSocketDirs()) {
      // $XDG_RUNTIME_DIR is usually /run/user/<uid>: already hidden by the empty /run, and bwrap cannot create
      // its mount point inside the read-only tmpfs (every command failed on desktops and CI: "Can't mkdir
      // parents for /run/user/1001: Read-only file system")
      if (hidden.some((h) => within(d, h))) continue;
      let st: fs.Stats | undefined;
      try {
        st = fs.lstatSync(d);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue; // /var/run → /run is covered by /run
      if (within(o.workspace, d)) continue; // never hide the workspace itself
      a.push('--tmpfs', d);
      hidden.push(d);
    }
    // the resolver files are bound back while the tmpfs is still writable (bwrap creates their parent directories
    // in it), and only then is it made read-only. In the other order every command with host networking failed
    // where /etc/resolv.conf points into /run (systemd-resolved: "Can't mkdir parents for
    // /run/systemd/resolve/stub-resolv.conf: Read-only file system").
    if (o.keepResolver) for (const f of o.resolverFiles ?? resolverFiles()) a.push('--ro-bind', f, f);
    for (const d of hidden) a.push('--remount-ro', d);
  }
  if (o.strictArgs) a.push(...o.strictArgs);
  for (const d of o.writable ?? []) a.push('--bind-try', d, d);
  const scope = o.filesystem === 'read-only' ? undefined : o.writeScope;
  const wsRo = o.filesystem === 'read-only' || !!scope;
  a.push(wsRo ? '--ro-bind' : '--bind', o.workspace, o.workspace);
  // v1.8 F024: the main checkout (and other members' worktree directory) stays read-only, whatever was bound writable
  // above (an extra directory or cache that contains it); the member's own worktree and temp stay writable
  const over = (o.readOnlyOver ?? []).filter((d) => fs.existsSync(d) && d !== o.workspace);
  for (const d of over) a.push('--ro-bind', d, d);
  for (const d of o.rebind ?? []) if (fs.existsSync(d) && over.some((r) => within(d, r))) a.push(wsRo && d === o.workspace ? '--ro-bind' : '--bind', d, d);
  // v1.8 T432: the write scope's directories and files, writable again inside the read-only workspace. After the
  // workspace and the isolation binds (bound before them, as `writable` is, they would be covered read-only); only
  // paths inside the workspace (an isolated agent's workspace is its own worktree: isolation root ∩ write scope).
  // The protected paths and placeholders the caller binds afterwards stay read-only inside them.
  for (const d of [...(scope?.dirs ?? []), ...(scope?.files ?? [])]) if (within(d, o.workspace) && d !== o.workspace) a.push('--bind-try', d, d);
  // N36: credential stores are hidden after the workspace and writable binds, so a workspace that contains one (the
  // home directory as workspace) cannot re-expose it; maskedPaths already split any store that contains the workspace.
  for (const d of o.denyRead ?? []) {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(d);
    } catch {
      continue;
    }
    if (st.isDirectory()) a.push('--tmpfs', d, '--remount-ro', d);
    else a.push('--ro-bind', '/dev/null', d);
  }
  return a;
}

/**
 * S1: the one builder for child sandboxes (a verifier, an external team member, a hook): the hardened base for this
 * config (credential stores from sandbox.denyRead, sockets hidden unless sandbox.unixSockets is "allow"), network
 * off unless asked, a PID namespace that dies with the harness, then the command.
 */
export function childSandboxArgs(cfg: HarnessConfig, o: { workspace: string; argv: string[]; network?: 'none' | 'host'; filesystem?: 'workspace-write' | 'read-only'; writable?: string[]; cwd?: string }): string[] {
  const sb = sandboxConfig(cfg);
  const ws = realOr(o.workspace);
  const writable = (o.writable ?? []).filter((w) => fs.existsSync(w));
  const denyRead = maskedPaths(cfg, sb, [ws, ...writable]);
  const deny = sb.unixSockets !== 'allow';
  const base = hardenedBwrapBase({ workspace: ws, writable, filesystem: o.filesystem ?? 'read-only', denyRead, hideSockets: deny, keepResolver: o.network === 'host' });
  // T560/T590: the host's unix sockets covered (as the command sandbox does), and non-IP families refused with an
  // isolated network where the socket guard works here
  if (deny) base.push(...socketMaskArgs({ visible: [ws, ...writable], hidden: denyRead, keep: [] }));
  const argv = o.network !== 'host' && socketGuardAvailable() ? (socketGuardArgv(o.argv, { unix: false, otherFamilies: true }) ?? o.argv) : o.argv;
  return [...base, ...(o.network === 'host' ? [] : ['--unshare-net']), '--unshare-pid', '--die-with-parent', '--chdir', o.cwd ?? ws, '--', ...argv];
}

/**
 * T560/T590 (normal sandbox, unixSockets "deny"): an empty read-only file over every host unix socket the command
 * would see (hostUnixSockets), after every other bind. Not one inside a directory the sandbox already hides (/tmp, the
 * private $TMPDIR, the runtime socket directories, the credential stores, `hidden`) unless it is inside one of the
 * `visible` binds (the workspace, writable dirs); never one of `keep` (the bridge's own proxy socket).
 */
export function socketMaskArgs(o: { visible: string[]; hidden: string[]; keep: string[]; sockets?: string[] }): string[] {
  const tmp = privateTmpdir();
  const hidden = [realOr('/tmp'), ...(tmp ? [tmp] : []), ...runtimeSocketDirs().map(realOr), ...o.hidden];
  const keep = new Set(o.keep.map(realOr));
  const a: string[] = [];
  for (const s of o.sockets ?? hostUnixSockets()) {
    if (keep.has(s)) continue;
    if (!o.visible.some((v) => within(s, v)) && hidden.some((h) => within(s, h))) continue;
    a.push('--ro-bind', '/dev/null', s);
  }
  return a;
}

/** Files among the read-only paths (an extension, or .envrc / config); everything else is a directory. */
function placeholderIsFile(p: string): boolean {
  const b = path.basename(p);
  // (.git/info/attributes is a file: as a directory placeholder git ignored it, but the read-only check could not read
  // it and stopped treating `git status` as read-only while the placeholder stood)
  return /[^.]\.[A-Za-z0-9]+$/.test(b) || b === '.envrc' || b === 'config' || b === 'commondir' || b === 'gitdir' || b === 'attributes';
}

let emptyFile: string | undefined;
/**
 * The source of a missing protected FILE's read-only placeholder: an empty regular file, so a program inside the
 * sandbox reads it as empty (as it would a missing file). /dev/null bound there cannot be opened (bwrap's binds are
 * nodev: EACCES), and git treats an unreadable .git/config as fatal ("unable to access … Permission denied").
 * Kept in a private directory of the harness's temp dir, which sandboxed commands do not see; re-created if changed.
 */
export function emptyPlaceholderSource(): string {
  try {
    if (emptyFile) {
      const st = fs.lstatSync(emptyFile);
      if (st.isFile() && st.size === 0) return emptyFile;
    }
  } catch {
    /* gone: make another */
  }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tugline-empty-'));
    const f = path.join(dir, 'empty');
    fs.writeFileSync(f, '', { mode: 0o444, flag: 'wx' });
    emptyFile = f;
    return f;
  } catch {
    return '/dev/null'; // still read-only; only unreadable
  }
}

/** The first ancestor of `abs` below `workspace` that exists and is not a directory (a linked worktree's `.git` file). */
function nonDirAncestor(workspace: string, abs: string): string | undefined {
  const rel = path.relative(workspace, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return undefined;
  const parts = rel.split(path.sep);
  for (let i = 1; i < parts.length; i++) {
    const p = path.join(workspace, ...parts.slice(0, i));
    try {
      if (!fs.statSync(p).isDirectory()) return p;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function lexists(p: string): boolean {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * T171 (round 2): the read-only paths missing at spawn that bwrap will create as empty placeholders (mount points) in
 * the host workspace, with their kind. `.git` itself is one when the workspace has no `.git` and a `.git/...` path is
 * read-only: without it a sandboxed `git init && git config core.fsmonitor <cmd>` writes a .git/config that the
 * host's git later runs. So `git init` inside the sandbox fails ("Read-only file system"); run it on the host.
 */
export function placeholderTargets(workspace: string, readOnly: string[]): Map<string, 'file' | 'dir'> {
  const out = new Map<string, 'file' | 'dir'>();
  for (const r of readOnly) {
    let abs = path.resolve(workspace, r);
    const parent = path.dirname(abs);
    if (nonDirAncestor(workspace, abs)) continue; // N48: a linked worktree's .git is a file (.git/info/attributes too)
    if (!within(abs, workspace) || abs === workspace || lexists(abs)) continue;
    if (!fs.existsSync(parent)) {
      const top = path.join(workspace, path.relative(workspace, abs).split(path.sep)[0]!);
      if (path.basename(top) !== '.git' || lexists(top)) continue; // only .git is protected when missing
      abs = top;
    }
    if (!fs.existsSync(path.dirname(abs))) continue; // bwrap could not create the mount point
    if (!out.has(abs)) out.set(abs, path.basename(abs) === '.git' ? 'dir' : placeholderIsFile(abs) ? 'file' : 'dir');
  }
  return out;
}

// T171 (round 2): the placeholders are registered with the protected-path guard (noteSandboxPlaceholder), which removes
// the empty ones (reapSandboxPlaceholders). Here: how many commands of this process still use each one, so neither
// a command's end nor the guard removes a placeholder another command still has mounted.
const placeholderUsers = new Map<string, number>();
let placeholderExitHook = false;

/** Mount points (as seen by any process on this machine) among `paths`; on doubt every path counts as mounted. */
function mountedAnywhere(paths: string[]): Set<string> {
  if (process.platform !== 'linux') return new Set();
  const found = new Set<string>();
  let pids: string[];
  try {
    pids = fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p));
  } catch {
    return new Set(paths);
  }
  const seen = new Set<string>();
  for (const pid of pids) {
    try {
      const ns = fs.readlinkSync(`/proc/${pid}/ns/mnt`);
      if (seen.has(ns)) continue;
      seen.add(ns);
    } catch {
      /* not ours to read, or gone: read its mountinfo anyway if we can */
    }
    let text: string;
    try {
      text = fs.readFileSync(`/proc/${pid}/mountinfo`, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      const mp = line.split(' ')[4];
      if (!mp) continue;
      const dec = mp.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
      // a sandbox still being set up shows its mounts under bwrap's staging root (…/newroot/<path>)
      for (const p of paths) if (dec === p || dec.endsWith(p)) found.add(p);
    }
  }
  return found;
}

setPlaceholderBusyHook((paths) => {
  const busy = new Set(paths.filter((p) => (placeholderUsers.get(p) ?? 0) > 0));
  const idle = paths.filter((p) => !busy.has(p));
  for (const p of idle.length ? mountedAnywhere(idle) : []) busy.add(p);
  return busy;
});

/** Count one spawn as a user of the placeholders it binds; the returned function releases them and reaps the idle ones. */
function holdPlaceholders(ws: string, held: string[]): () => void {
  for (const p of held) placeholderUsers.set(p, (placeholderUsers.get(p) ?? 0) + 1);
  if (!placeholderExitHook && held.length) {
    placeholderExitHook = true;
    process.on('exit', () => {
      placeholderUsers.clear(); // our commands die with us; a mount elsewhere still keeps its placeholder
      try {
        for (const w of new Set(sandboxPlaceholderPaths().map((p) => path.dirname(p)))) reapSandboxPlaceholders(w);
      } catch {
        /* best effort at exit */
      }
    });
  }
  let done = false;
  return () => {
    if (done) return;
    done = true;
    for (const p of held) {
      const n = (placeholderUsers.get(p) ?? 1) - 1;
      if (n > 0) placeholderUsers.set(p, n);
      else placeholderUsers.delete(p);
    }
    try {
      reapSandboxPlaceholders(ws);
    } catch {
      /* best effort: an empty placeholder left behind is harmless (an empty .mcp.json counts as absent) */
    }
  };
}

const GIT_INIT_HINT = /\.git\b[^\n]*(Read-only file system|Permission denied)|cannot mkdir[^\n]*\.git/;

export function bwrapArgs(spec: SpawnSpec, opts: { workspace: string; writable: string[]; readOnly: string[]; network: 'none' | 'proxy' | 'host'; proxySocket?: string; nodePath?: string; denyRead?: string[]; filesystem?: 'workspace-write' | 'read-only'; unixSockets?: UnixSocketPolicy; isolation?: WorktreeIsolation; writeScope?: WriteScopePaths; socketGuard?: SocketGuardOptions; strictScope?: StrictScopeInput }): string[] {
  const iso = opts.isolation;
  const scope = opts.filesystem === 'read-only' ? undefined : opts.writeScope;
  const strictPlan = opts.strictScope ? strictScopePlan(opts.strictScope) : undefined;
  const a = hardenedBwrapBase({ workspace: opts.workspace, writable: opts.writable, filesystem: opts.filesystem, denyRead: opts.denyRead, hideSockets: opts.unixSockets !== 'allow', keepResolver: opts.network === 'host', writeScope: scope, strictArgs: strictPlan?.args, ...(iso ? { readOnlyOver: iso.readOnly, rebind: [iso.root, iso.tmp] } : {}) });
  // T171: --ro-bind-try SKIPS a path that does not exist at spawn, and the command could then create it (a new
  // .envrc, .vscode/, .git/ inside the writable workspace). Bind a read-only placeholder instead: /dev/null for a
  // file, an empty read-only tmpfs for a directory (and a missing .git, see placeholderTargets). bwrap leaves the
  // empty mount point behind in the workspace; the sandbox wrapper removes it when the command ends.
  // T380: with a read-only workspace a missing protected path cannot be created anyway, and bwrap cannot create its
  // mount point there either ("Can't create file … Read-only file system": every command failed). Placeholders are
  // only needed inside the directories this command can write: a member's own worktree and temp (N48).
  // T432: the same with a write scope: only inside the scope's directories (and the member's temp).
  const writableInside = opts.filesystem === 'read-only' ? [iso?.tmp, iso && iso.root !== opts.workspace ? iso.root : undefined].filter((d): d is string => !!d) : scope ? [...scope.dirs, iso?.tmp].filter((d): d is string => !!d) : undefined;
  const placeholders = new Map([...placeholderTargets(opts.workspace, opts.readOnly)].filter(([abs]) => !writableInside || writableInside.some((w) => within(abs, w))));
  for (const [abs, kind] of placeholders) {
    noteSandboxPlaceholder(abs); // the guard and the wrapper remove the empty mount point bwrap leaves
    if (kind === 'file' && path.basename(abs) === 'commondir') {
      // T334: git refuses an EMPTY commondir ("failed to read"), in the sandbox and on the host while the command runs;
      // "." (the git dir itself) means the same as no commondir. Written here, bound read-only, removed afterwards.
      try {
        fs.writeFileSync(abs, '.', { flag: 'wx' });
      } catch {
        /* raced into existence: bound read-only as it is */
      }
      a.push('--ro-bind', abs, abs);
    } else if (kind === 'file') a.push('--ro-bind', emptyPlaceholderSource(), abs);
    else a.push('--tmpfs', abs, '--remount-ro', abs);
  }
  // Persistence vectors, protected paths and agent-control files stay read-only even inside the writable workspace.
  const scopePaths = new Set([...(scope?.dirs ?? []), ...(scope?.files ?? [])]);
  for (const r of opts.readOnly) {
    let abs = path.resolve(opts.workspace, r);
    // WS24 (N48): in a linked git worktree `.git` is a FILE (gitdir: …), so `.git/hooks` cannot be bound (bwrap fails
    // with ENOTDIR and no command runs); the hooks live in the common git dir, already read-only (outside the
    // workspace). Bind the `.git` file itself read-only instead, so the agent cannot repoint the worktree's gitdir.
    abs = nonDirAncestor(opts.workspace, abs) ?? abs; // deeper paths too (.git/info/attributes, T334)
    // (T432: a write-scope path that is also a protected path is still bound read-only over the scope's writable bind)
    if ((a.includes(abs) && (!scopePaths.has(abs) || (opts.denyRead ?? []).includes(abs))) || [...placeholders.keys()].some((ph) => within(abs, ph))) continue;
    // T171 (round 2): a path that exists now is bound with --ro-bind, not -try: if it disappears before bwrap mounts
    // it (another session removing its placeholder), the command fails instead of running with the path writable.
    a.push(fs.existsSync(abs) ? '--ro-bind' : '--ro-bind-try', abs, abs);
  }
  if (opts.network === 'proxy' && opts.proxySocket) a.push('--bind', path.dirname(opts.proxySocket), path.dirname(opts.proxySocket));
  // T560/T590: unixSockets "deny" without the full guard (the normal sandbox): every host unix socket the command could
  // see is covered by an empty file (the bridges' own sockets stay)
  const ownSocket = spec.args[0] === '-e' && spec.args[1] === BRIDGE_JS ? spec.args[2] : undefined;
  if (opts.unixSockets !== 'allow' && !opts.socketGuard?.unix) a.push(...socketMaskArgs({ visible: [opts.workspace, ...opts.writable, ...(iso ? [iso.root, iso.tmp] : [])], hidden: [...(opts.denyRead ?? []), ...(strictPlan?.remount ?? [])], keep: [opts.proxySocket, ownSocket].filter((s): s is string => !!s) }));
  // the strict read scope's hidden roots become read-only once everything inside them is mounted (non-recursive)
  for (const h of strictPlan?.remount ?? []) a.push('--remount-ro', h);
  if (opts.network !== 'host') a.push('--unshare-net');
  a.push('--unshare-pid', '--die-with-parent', '--chdir', spec.cwd, '--');
  // T560: the socket guard goes between the bridge (which must reach its proxy socket) and the command
  // A harness-built spec that starts with a bridge of its own (eval/external.ts: an external agent's model bridge) keeps
  // that bridge outside the filter too; a model command is always a shell line, never this shape.
  const own = spec.args[0] === '-e' && spec.args[1] === BRIDGE_JS && spec.args.length >= 5 ? [spec.file, ...spec.args.slice(0, 4)] : [];
  const guarded = opts.socketGuard ? socketGuardArgv([spec.file, ...spec.args].slice(own.length), opts.socketGuard) : undefined;
  const cmd = opts.socketGuard ? guarded && [...own, ...guarded] : [spec.file, ...spec.args];
  if (!cmd) throw new Error('the socket guard cannot be built on this machine (see socketGuardAvailable)');
  if (opts.network === 'proxy' && opts.proxySocket) a.push(opts.nodePath ?? process.execPath, '-e', BRIDGE_JS, opts.proxySocket, String(BRIDGE_PORT), ...cmd);
  else a.push(...cmd);
  return a;
}

// ------------------------------------------------------------ seatbelt

function sbplString(s: string): string {
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * N36: the base of the "restrictive" Seatbelt profile (sandbox.seatbelt: "restrictive"): deny by default, then
 * reads, process execution, signals to self and the sysctls ordinary programs read.
 * Ported from Qwen Code packages/cli/src/serve/sandbox-macos-restrictive-proxied.sb (c726d2c), Apache-2.0,
 * Copyright 2025 Google LLC / Qwen Team. Modified by Tugline contributors, 2026-10-31: used per command rather
 * than for the whole CLI; the write list is ours (workspace, temp, caches; protected paths re-denied); credential
 * stores are denied for reads (theirs allows every read); no debugger port; network only to our proxy port.
 */
const RESTRICTIVE_BASE = [
  '(deny default)',
  '(allow file-read*)',
  '(allow process-exec)',
  '(allow process-fork)',
  '(allow signal (target self))',
  '(allow mach-lookup (global-name "com.apple.sysmond"))',
  '(allow file-ioctl (regex #"^/dev/tty.*"))',
  '(allow sysctl-read',
  ...['hw.activecpu', 'hw.busfrequency_compat', 'hw.byteorder', 'hw.cacheconfig', 'hw.cachelinesize_compat', 'hw.cpufamily', 'hw.cpufrequency_compat', 'hw.cputype', 'hw.l1dcachesize_compat', 'hw.l1icachesize_compat', 'hw.l2cachesize_compat', 'hw.l3cachesize_compat', 'hw.logicalcpu_max', 'hw.machine', 'hw.ncpu', 'hw.nperflevels', 'hw.optional.arm.FEAT_BF16', 'hw.optional.arm.FEAT_DotProd', 'hw.optional.arm.FEAT_FCMA', 'hw.optional.arm.FEAT_FHM', 'hw.optional.arm.FEAT_FP16', 'hw.optional.arm.FEAT_I8MM', 'hw.optional.arm.FEAT_JSCVT', 'hw.optional.arm.FEAT_LSE', 'hw.optional.arm.FEAT_RDM', 'hw.optional.arm.FEAT_SHA512', 'hw.optional.armv8_2_sha512', 'hw.packages', 'hw.pagesize_compat', 'hw.physicalcpu_max', 'hw.tbfrequency_compat', 'hw.vectorunit', 'kern.hostname', 'kern.maxfilesperproc', 'kern.osproductversion', 'kern.osrelease', 'kern.ostype', 'kern.osvariant_status', 'kern.osversion', 'kern.secure_kernel', 'kern.usrstack64', 'kern.version', 'sysctl.proc_cputype'].map((n) => `  (sysctl-name "${n}")`),
  '  (sysctl-name-prefix "hw.perflevel"))',
];

/**
 * SBPL profile: read everywhere, write only to the workspace, temp and cache
 * dirs (persistence paths re-denied), network only to the proxy port (or none).
 * In SBPL the last matching rule wins, so the denies after the allows take effect.
 */
export function seatbeltProfile(opts: { workspace: string; writable: string[]; readOnly: string[]; network: 'none' | 'proxy' | 'host'; proxyPort?: number; tmpDirs?: string[]; denyRead?: string[]; filesystem?: 'workspace-write' | 'read-only'; style?: 'permissive' | 'restrictive'; unixSockets?: UnixSocketPolicy; isolation?: WorktreeIsolation; writeScope?: WriteScopePaths }): string {
  const ws = realOr(opts.workspace);
  const scope = opts.filesystem === 'read-only' ? undefined : opts.writeScope;
  const wsRo = opts.filesystem === 'read-only' || !!scope;
  const tmp = [...new Set(['/private/tmp', '/private/var/folders', ...(opts.tmpDirs ?? []).map(realOr)])];
  const restrictive = opts.style === 'restrictive';
  const lines = [
    '(version 1)',
    `; Tugline sandbox profile (generated, SPEC C2${restrictive ? ', N36 restrictive' : ''})`,
    ...(restrictive ? RESTRICTIVE_BASE : ['(allow default)']),
    '(deny file-write*)',
    '(allow file-write*',
    ...(wsRo ? [] : [`  (subpath ${sbplString(ws)})`]),
    ...tmp.map((t) => `  (subpath ${sbplString(t)})`),
    ...opts.writable.map((d) => `  (subpath ${sbplString(realOr(d))})`),
    '  (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper")',
    '  (regex #"^/dev/ttys[0-9]+$") (regex #"^/dev/fd/"))',
  ];
  // v1.8 F024: an agent in its own worktree: the main checkout and every other worktree (temp dir oh-wt-*, the board's
  // directory) are not writable, even though the temp directories are; its own worktree and temp are (last rule wins)
  const iso = opts.isolation;
  if (iso) {
    const esc = (x: string) => x.replace(/[\\^$.|?*+()[\]{}"]/g, (c) => `\\${c}`);
    lines.push(`(deny file-write*\n${[...iso.readOnly.map((d) => `  (subpath ${sbplString(realOr(d))})`), ...iso.foreignPrefixes.map((p) => `  (regex #"^${esc(p)}")`)].join('\n')})`);
    lines.push(`(allow file-write*\n${[...(wsRo ? [] : [iso.root]), iso.tmp].map((d) => `  (subpath ${sbplString(realOr(d))})`).join('\n')})`);
  }
  // v1.8 T432 (and T435 for sandbox.filesystem "read-only"): a read-only workspace stays read-only even where an
  // allow above covers it (the workspace under the temp directory, an extra directory or cache that contains it); a
  // write scope's directories and files are writable again (last rule wins), the protected paths re-denied below
  if (wsRo) {
    lines.push(`(deny file-write*\n  (subpath ${sbplString(ws)}))`);
    const allow = [...(scope?.dirs ?? []).map((d) => `  (subpath ${sbplString(realOr(d))})`), ...(scope?.files ?? []).map((f) => `  (literal ${sbplString(realOr(f))})`), ...(iso && within(realOr(iso.tmp), ws) ? [`  (subpath ${sbplString(realOr(iso.tmp))})`] : [])];
    if (allow.length) lines.push(`(allow file-write*\n${allow.join('\n')})`);
  }
  // T435 round 3: Seatbelt matches real paths: a read-only path reached through a symlink is denied at its target
  if (opts.readOnly.length) lines.push(`(deny file-write*\n${[...new Set(opts.readOnly.flatMap((r) => [path.resolve(ws, r), realOr(path.resolve(ws, r))]))].map((r) => `  (subpath ${sbplString(r)})`).join('\n')})`);
  // N36: credential stores are unreadable (and unwritable), not just read-only
  if (opts.denyRead?.length) lines.push(`(deny file-read* file-write*\n${opts.denyRead.map((d) => `  (subpath ${sbplString(realOr(d))})`).join('\n')})`);
  if (restrictive && opts.network === 'host') lines.push('(allow network*)');
  if (opts.network !== 'host') {
    lines.push('(deny network*)');
    // local servers started by tests (bind/listen on loopback) keep working
    lines.push('(allow network-bind (local ip "localhost:*"))', '(allow network-inbound (local ip "localhost:*"))');
    if (opts.network === 'proxy' && opts.proxyPort) lines.push(`(allow network-outbound (remote ip ${sbplString(`localhost:${opts.proxyPort}`)}))`);
  }
  // WS17 review F2: host daemon sockets (Docker Desktop's ~/.docker/run/docker.sock behind /var/run/docker.sock,
  // Podman's machine socket, containerd …) are host root: never connectable, in every network mode, last rule wins.
  // With network none/proxy `(deny network*)` already refuses every unix-socket connect; host networking needs the list.
  if (opts.unixSockets !== 'allow') {
    if (opts.network === 'host') lines.push(
      '(deny network-outbound',
      '  (remote unix-socket (path-regex #"/(docker|dockerd|containerd|podman|buildkitd|cri-dockerd|crio|lxd|incus)(\\.sock(et)?)?$"))',
      '  (remote unix-socket (path-regex #"/(docker|containerd|podman|buildkit|lxd|incus)/[^/]*\\.sock(et)?$"))',
      '  (remote unix-socket (path-regex #"^/(private/)?var/run/")))');
    lines.push(
      `(deny file-read* file-write* (regex #"/\\.docker/run/") (regex #"/\\.local/share/containers/podman/machine/") (literal "/var/run/docker.sock") (literal "/private/var/run/docker.sock"))`,
    );
  }
  return lines.join('\n') + '\n';
}

// ------------------------------------------------------------ proxy lifecycle

interface ProxyHandle {
  proxy: DomainProxy;
  socket: string;
}
const proxies = new Map<string, ProxyHandle>();
let exitHooked = false;

export function upstreamFor(sb: SandboxConfig): { upstream?: string; noProxy: string[] } {
  const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',').filter(Boolean);
  if (sb.upstreamProxy === 'none') return { noProxy };
  if (sb.upstreamProxy !== 'env') return { upstream: sb.upstreamProxy, noProxy };
  const env = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.HTTP_PROXY ?? process.env.http_proxy;
  return { upstream: env && /^https?:\/\//.test(env) ? env.replace(/^https:/, 'http:') : undefined, noProxy };
}

/** The shared allowlist proxy for this config (started synchronously on first use). */
export function proxyFor(cfg: HarnessConfig): ProxyHandle {
  const sb = sandboxConfig(cfg);
  const key = JSON.stringify([sb.allowDomains, sb.upstreamProxy]);
  let h = proxies.get(key);
  if (!h) {
    const { upstream, noProxy } = upstreamFor(sb);
    const proxy = new DomainProxy({ allowDomains: sb.allowDomains, upstream, noProxy, upstreamByName: sb.upstreamConnect === 'name' });
    // A short path in the real temp dir: unix socket paths are limited to ~104 bytes.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sbx-'));
    const socket = path.join(dir, 'proxy.sock');
    proxy.listenUnix(socket);
    // T176: the socket directory is removed when the process ends (it used to stay in the temp dir for good)
    if (!exitHooked) {
      exitHooked = true;
      process.once('exit', () => {
        for (const x of proxies.values()) fs.rmSync(path.dirname(x.socket), { recursive: true, force: true });
      });
    }
    h = { proxy, socket };
    proxies.set(key, h);
  }
  return h;
}

/** Stop all proxies (tests). */
export function closeSandboxProxies(): void {
  for (const h of proxies.values()) {
    h.proxy.close();
    fs.rmSync(path.dirname(h.socket), { recursive: true, force: true });
  }
  proxies.clear();
}

function proxyEnv(env: NodeJS.ProcessEnv, url: string): NodeJS.ProcessEnv {
  const e = { ...env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) e[k] = url;
  // Everything must go through the proxy: inherited NO_PROXY lists (localhost, intranets) are dropped.
  for (const k of ['NO_PROXY', 'no_proxy', 'npm_config_noproxy', 'GLOBAL_AGENT_NO_PROXY']) delete e[k];
  e.npm_config_proxy = url;
  e.npm_config_https_proxy = url;
  e.TUGLINE_SANDBOX_PROXY = url;
  return e;
}

/** A spec that fails with an explanation (fail closed). */
export function refusingSpec(spec: SpawnSpec, why: string, cause: 'required' | 'named' = 'required'): SpawnSpec {
  const because = cause === 'required' ? 'Sandboxing is required (sandbox.require / managed forceSandbox)' : 'The sandbox runner was named explicitly (sandbox.runner), so commands are refused instead of running unsandboxed; set sandbox.runner to "auto" or "none" to change that';
  const msg = `Tugline: command not run: ${why}. ${because}; run \`tug sandbox status\` to see why.`;
  return { ...spec, file: '/bin/sh', args: ['-c', 'printf "%s\\n" "$1" >&2; exit 126', 'oh-sandbox', msg], runner: 'refused' };
}

/** N36: the credential paths to hide for this workspace: existing, real paths, split so the workspace and writable dirs stay visible. */
export function maskedPaths(cfg: HarnessConfig, sb: SandboxConfig, keep: string[]): string[] {
  const keepReal = keep.map(realOr);
  const list = (d: string) => {
    try {
      return fs.readdirSync(d);
    } catch {
      return [];
    }
  };
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  const out = new Set<string>();
  for (const d of denyReadPaths({ homeDir: cfg.homeDir, sandbox: sb })) {
    if (!fs.existsSync(d)) continue;
    for (const m of splitAround(realOr(d), keepReal, list, isDir)) out.add(m);
  }
  return [...out];
}

const scratchOf = new WeakMap<object, string>();

/** Build the wrapper for a config (exported for tests). */
export function sandboxWrapper(cfg: HarnessConfig, workspace?: string, avail: (k: AvailKind) => boolean = runnerAvailable): CommandWrap | undefined {
  const sb = sandboxConfig(cfg);
  const sel = selectRunner(cfg, avail);
  if (sel.kind === 'docker' || sel.kind === 'podman') return undefined; // shell.ts runs the container itself
  if (sel.kind === 'none') {
    const explicit = EXPLICIT.has(requestedRunner(cfg));
    if (sel.unavailable && (explicit || sb.required)) return (spec) => refusingSpec(spec, sel.unavailable!, sb.required ? 'required' : 'named');
    if (sb.required) return (spec) => refusingSpec(spec, 'no sandbox selected (the runner is "none")');
    // R1 (B): no filesystem sandbox, but a command still cannot outlive the harness (or leave processes behind).
    // Not inside an eval container: the command then runs in `docker exec` (which may have no bwrap), and the
    // per-run container already bounds what it leaves behind.
    if (processLifetimeEnforced(cfg) && !(cfg as { evalContainer?: unknown }).evalContainer) return (spec) => ({ ...spec, file: 'bwrap', args: lifetimeArgs(spec) });
    return undefined;
  }
  const net = networkMode(sb);
  // v1.8 F024: an agent in its own worktree: its worktree is the workspace (never what another agent sharing this
  // config last set), its own temp directory is writable and is TMPDIR
  const iso = isolationOf(cfg);
  // an extra writable directory that holds the main checkout, the temp directory (where the other worktrees live) or
  // the board's worktrees is not bound writable for an isolated member: narrower, never a way into a sibling
  const tmpReal = realOr(os.tmpdir());
  const keepWritable = (w: string): boolean => {
    if (!iso) return true;
    const r = realOr(w);
    return !within(tmpReal, r) && !iso.readOnly.some((ro) => within(ro, r) || within(r, ro));
  };
  const unscopedWritable = [...writableDirs(cfg, sb).filter(keepWritable), ...(iso ? [iso.tmp] : [])];
  // v1.8 strict profile (strictSandboxFor): registry credentials leave the environment in every runner (T351)
  const strict = sb.profile === 'strict';
  return (spec1) => {
    const spec0 = strict ? { ...spec1, env: scrubStrictEnv(spec1.env) } : spec1;
    const spec = iso ? { ...spec0, env: { ...spec0.env, TMPDIR: iso.tmp, TMP: iso.tmp, TEMP: iso.tmp } } : spec0;
    const ws = iso ? realOr(iso.root) : realOr(workspace ?? workspaceOf.get(cfg) ?? spec.cwd);
    // v1.8 T432: the agent's write scope (permissions.writeOnly), resolved now (it is a live view of the agent's policy,
    // and its directories must exist): the workspace is read-only except the scope's directories and files
    const writeScope = commandWriteScope(cfg, ws, sb);
    const writable = writeScope ? [...scopedWritable(cfg, sb, ws, writeScope, keepWritable), ...(iso ? [iso.tmp] : [])] : unscopedWritable;
    // R1 layer 3: protected paths and agent-control files, expanded now (globs match what exists at spawn time).
    const readOnly = [...new Set([...sb.readOnlyPaths, ...readOnlyRoots(ws, protectedSet(guardedGlobs(cfg.permissions.protectedPaths)))])];
    const denyRead = maskedPaths(cfg, sb, [ws, spec.cwd, ...writable.filter((w) => fs.existsSync(w))]);
    if (sel.kind === 'bwrap') {
      // T560: the socket guard. Strict: no unix socket at all (complete, whatever the path: a remembered run is refused
      // where the guard cannot work). Normal: non-IP families refused with an isolated network, and with unixSockets
      // "deny" the host's sockets covered one by one (bwrapArgs, socketMaskArgs), so a command can still create its
      // own (Chromium's process singleton needs one: refusing socket(AF_UNIX) made every headless Chrome abort).
      const want = { unix: strict, otherFamilies: net !== 'host' };
      const guard = want.unix || want.otherFamilies ? socketGuardAvailable() : false;
      if (strict && !guard) return refusingSpec(spec, 'the strict sandbox cannot refuse unix sockets here (a nested bwrap with a seccomp filter does not work on this machine; on Ubuntu 23.10+ the AppArmor profile bwrap-userns-restrict prevents it)');
      const socket = net === 'proxy' ? proxyFor(cfg).socket : undefined;
      const env = socket ? proxyEnv(spec.env, `http://127.0.0.1:${BRIDGE_PORT}`) : spec.env;
      const strictScope = strict ? { env: spec.env, keep: [path.dirname(path.dirname(realOr(process.execPath))), ...[bwrapPath()].filter((b): b is string => !!b)] } : undefined;
      // T171 (round 2): the placeholders bwrap creates for missing read-only paths are removed when the command ends
      // (T380/T432: with a read-only or scoped workspace only those inside a writable part are created)
      const inside = sb.filesystem === 'read-only' ? [iso?.tmp, iso && iso.root !== ws ? iso.root : undefined] : writeScope ? [...writeScope.dirs, iso?.tmp] : undefined;
      const targets = new Map([...placeholderTargets(ws, readOnly)].filter(([abs]) => !inside || inside.some((w) => !!w && within(abs, w))));
      const args = bwrapArgs(spec, { workspace: ws, writable, readOnly, network: net, proxySocket: socket, denyRead, filesystem: sb.filesystem, unixSockets: sb.unixSockets, isolation: iso, writeScope, socketGuard: guard ? want : undefined, strictScope });
      // the placeholders this spawn creates, and those an earlier one left that it now binds as existing paths
      const held = [...new Set([...targets.keys(), ...sandboxPlaceholderPaths().filter((p) => within(p, ws))])];
      const release = holdPlaceholders(ws, held);
      const gitGuarded = held.some((p) => path.basename(p) === '.git');
      const prev = spec.onExit;
      const onExit = (output = ''): string | undefined => {
        const before = prev?.(output) || undefined;
        release();
        const note = gitGuarded && GIT_INIT_HINT.test(output) ? `[sandbox: the workspace has no .git, and the sandbox keeps .git read-only so a command cannot plant git config or hooks that the host later runs. Run \`git init\` (and other first-time repository setup) outside the sandbox, then retry.]` : undefined;
        return [before, note].filter(Boolean).join('\n') || undefined;
      };
      return { ...spec, file: 'bwrap', args, env, runner: 'bwrap', onExit };
    }
    if (sel.kind === 'landlock') {
      const abi = Math.min(landlockProbe().abi, sb.landlock?.maxAbi ?? 99);
      if (abi < LANDLOCK_MIN_ABI) return refusingSpec(spec, `Landlock ABI ${abi} is below ${LANDLOCK_MIN_ABI}: truncate(2) is not controlled (Linux 6.2+ needed)`);
      const port = net === 'proxy' ? proxyFor(cfg).proxy.listenTcpSync() : undefined;
      const env = port ? proxyEnv(spec.env, `http://127.0.0.1:${port}`) : spec.env;
      let scratch = scratchOf.get(cfg);
      if (!scratch || !fs.existsSync(scratch)) scratchOf.set(cfg, (scratch = makeScratch()));
      // a PTY run: the helper allocates the terminal itself before it confines (no /dev/pts grant)
      const inner = spec.ptyInner ? { ...spec, file: spec.ptyInner.file, args: spec.ptyInner.args, ptyInner: undefined } : spec;
      return landlockSpec({ ...inner, env, runner: 'landlock' }, { pty: !!spec.ptyInner, workspace: ws, writable: writable.filter((w) => fs.existsSync(w)), denyRead, filesystem: sb.filesystem, network: net, proxyPort: port, scratch, maxAbi: sb.landlock?.maxAbi, requireNetwork: sb.required, unixSockets: sb.unixSockets ?? 'deny', writeScope });
    }
    const port = net === 'proxy' ? proxyFor(cfg).proxy.listenTcpSync() : undefined;
    const env = port ? proxyEnv(spec.env, `http://127.0.0.1:${port}`) : spec.env;
    const profile = seatbeltProfile({ workspace: ws, writable, readOnly, network: net, proxyPort: port, tmpDirs: [os.tmpdir()], denyRead, filesystem: sb.filesystem, style: sb.seatbelt, unixSockets: sb.unixSockets, isolation: iso, writeScope });
    return { ...spec, file: '/usr/bin/sandbox-exec', args: ['-p', profile, spec.file, ...spec.args], env, runner: 'seatbelt' };
  };
}

/**
 * v1.8 round 3 (the yolo sandbox rule): does every command of this config run under an OS sandbox that confines its
 * writes to the workspace (plus temp and the default package caches, which the policy treats as scratch) with the
 * protected paths and agent-control files read-only in the kernel? Then a description of it (for the reason the user
 * sees), else null. Yes for bwrap, Seatbelt and per-command docker/podman containers that are really in force (not
 * refusing), with the default read-only paths kept and no extra writable directory beyond the defaults and the
 * agent's own additional directories. No for Landlock (it cannot make a path read-only beneath the writable
 * workspace, landlock.ts), for no sandbox, and for an eval container (it mounts the workspace writable as a whole).
 */
export function writeConfinement(cfg: HarnessConfig, avail: (k: AvailKind) => boolean = runnerAvailable): string | null {
  try {
    if ((cfg as { evalContainer?: unknown }).evalContainer) return null;
    const st = sandboxStatus(cfg, avail);
    if (st.refusing || !['bwrap', 'seatbelt', 'docker', 'podman'].includes(st.runner)) return null;
    const sb = sandboxConfig(cfg);
    if (!DEFAULT_READ_ONLY_PATHS.every((p) => sb.readOnlyPaths.includes(p))) return null;
    const defaults = new Set(DEFAULT_SANDBOX.allowWrite.map((w) => path.resolve(expandHome(w))));
    if (sb.allowWrite.some((w) => !defaults.has(path.resolve(expandHome(w))))) return null;
    return `${st.runner}: writes confined to the workspace${sb.filesystem === 'read-only' ? ' (mounted read-only)' : ''}, temp and package caches, protected paths read-only`;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ v1.8 "contain, then release": the strict profile

/** The strict sandbox a remembered project command runs in, or why there is none (then it is not run on the memory). */
export type StrictSandbox = { config: HarnessConfig; runner: RunnerKind; summary: string } | { unavailable: string };

/**
 * v1.8 (the user's decision "contain, then release"): a command that runs project-defined code and is allowed on a
 * REMEMBERED approval (a stored "Always allow", or a user rule naming the exact command) runs without a fresh human
 * look. The build-config fingerprint cannot list every file a build tool reads, so what such a run can reach is
 * bounded here instead, in the kernel:
 *  - network: only the package registries of `sandbox.allowDomainsPreset` (through the sandbox proxy); the user's own
 *    `allowDomains` and `network: "host"` do not apply; no preset (or `network: "none"`) is no network at all;
 *  - writes: the workspace (as `sandbox.filesystem` and the write scope allow) and the sandbox's private temp only:
 *    no `allowWrite` cache directory, no `additionalDirectories`;
 *  - protected paths and the default read-only paths (.git, hooks, agent-control files) read-only, whatever
 *    `readOnlyPaths` says; the credential stores (`denyRead` and its defaults, the Tugline home) unreadable, with no
 *    `allowRead` exception;
 *  - required: if the runner disappears the command is refused, never run unsandboxed.
 * Only runners that make paths read-only in the kernel qualify: bwrap, Seatbelt, or a per-command docker/podman
 * container (only the workspace is mounted; network off). The runner "none" is lifted to "auto" (stricter); Landlock
 * cannot keep a protected path read-only beneath the writable workspace, so it does not qualify. `workspace`: the
 * workspace the commands run for (the wrapper of the returned config resolves it there).
 */
export function strictSandboxFor(cfg: HarnessConfig, workspace: string, avail: (k: AvailKind) => boolean = runnerAvailable, platform: NodeJS.Platform = process.platform): StrictSandbox {
  let sb: SandboxConfig;
  try {
    sb = sandboxConfig(cfg);
  } catch (e) {
    return { unavailable: `the sandbox settings are invalid (${(e as Error).message})` };
  }
  const presets = sb.allowDomainsPreset.filter((p) => DOMAIN_PRESETS[p]);
  const network: 'none' | 'proxy' = sb.network === 'none' || !presets.length ? 'none' : 'proxy';
  const readOnlyPaths = [...new Set([...DEFAULT_READ_ONLY_PATHS, ...sb.readOnlyPaths])];
  const want = requestedRunner(cfg);
  const runner = want === 'none' || want === 'landlock' ? 'auto' : want;
  const sandbox: Partial<SandboxConfig> = {
    ...(cfg.sandbox ?? {}),
    runner,
    mode: undefined,
    network,
    allowDomains: [],
    allowDomainsPreset: network === 'proxy' ? presets : [],
    allowWrite: [],
    readOnlyPaths,
    allowRead: [],
    // confirming review T569: credential files inside the toolchain directories the strict read scope keeps
    denyRead: [...new Set([...(sb.denyRead ?? []), ...STRICT_DENY_READ])],
    unixSockets: 'deny',
    required: true,
    require: true,
    profile: 'strict',
  };
  const container = runner === 'docker' || runner === 'podman';
  const c: HarnessConfig = {
    ...cfg,
    shell: { ...cfg.shell, sandbox: runner === 'podman' ? 'auto' : runner, requireSandbox: true, ...(container ? { dockerNetwork: 'none' as const } : {}) },
    permissions: { ...cfg.permissions, additionalDirectories: [] },
    sandbox,
  };
  const sel = selectRunner(c, avail, platform);
  if (!['bwrap', 'seatbelt', 'docker', 'podman'].includes(sel.kind)) {
    const why = sel.kind === 'landlock' ? 'only Landlock is available, and it cannot keep protected paths read-only inside the writable workspace' : (sel.unavailable ?? 'no OS sandbox is selected');
    return { unavailable: `no OS sandbox can contain it (${why})` };
  }
  workspaceOf.set(c, workspace);
  const net = container ? 'network off' : network === 'proxy' ? `network only to the package registries (${presets.join(', ')})` : 'network off';
  return { config: c, runner: sel.kind, summary: `${sel.kind} strict sandbox: ${net}, writes only to the workspace and temp, protected paths read-only, ${sel.kind === 'bwrap' ? 'outside the workspace only system and toolchain directories readable, unix sockets refused' : 'credential stores unreadable'}, registry credentials removed from the environment` };
}

registerCommandWrapper('ws3-sandbox', (cfg) => sandboxWrapper(cfg));
// re-check RC-2: the project clamp compares with the runner "auto" really selects here
setEffectiveRunnerHook((cfg) => selectRunner(cfg).kind as RunnerName);
// R1 guard (git config tier, review H2): agent commands cannot write .git/config when they run in an OS sandbox that
// mounts it read-only, so an edit seen while nothing runs is the user's own
setGitConfigSandboxedHook((cfg) => {
  try {
    const st = sandboxStatus(cfg);
    // only runners that mount read-only in the kernel: Landlock cannot make a path read-only beneath a writable
    // directory (landlock.ts), and on ABI < 6 a command can kill its helper and leave detached children (review)
    return ['bwrap', 'seatbelt', 'docker', 'podman'].includes(st.runner) && !st.refusing && sandboxConfig(cfg).readOnlyPaths.some((p) => p === '.git/config' || p === '.git');
  } catch {
    return false;
  }
});
// N36 review finding 12: what a config's commands should run under, to compare with what the spawn really used
const expectedCache = new WeakMap<object, { runner: string; refusing: boolean }>();
setExpectedRunnerHook((cfg) => {
  let e = expectedCache.get(cfg);
  if (!e) {
    const st = sandboxStatus(cfg);
    expectedCache.set(cfg, (e = { runner: st.runner, refusing: st.refusing }));
  }
  return e;
});
// N36: per-command containers keep protected paths read-only too
setContainerReadOnlyHook((cfg, root) => {
  const sb = sandboxConfig(cfg);
  const ws = realOr(root);
  const rel = [...sb.readOnlyPaths.map((r) => path.resolve(ws, r)).filter((p) => fs.existsSync(p)), ...readOnlyRoots(ws, protectedSet(guardedGlobs(cfg.permissions.protectedPaths)))];
  // v1.8 T432: a write scope: the workspace is mounted read-only and only the scope's paths writable inside it
  const scope = commandWriteScope(cfg, ws, sb);
  // final review (T473): the read-only paths missing at spawn get read-only placeholders in the container too (bwrap's
  // placeholderTargets; the empty mount points the engine leaves are registered with the guard, which removes them)
  const readOnlyWs = sb.filesystem === 'read-only' || !!scope;
  const placeholders = readOnlyWs ? [] : [...placeholderTargets(ws, sb.readOnlyPaths)].map(([p, kind]) => ({ path: p, kind }));
  for (const p of placeholders) noteSandboxPlaceholder(p.path);
  return { readOnly: [...new Set([...rel, ...placeholders.map((p) => p.path)])], readOnlyWorkspace: readOnlyWs, ...(scope ? { writable: [...scope.dirs, ...scope.files] } : {}), ...(placeholders.length ? { placeholders } : {}) };
});

// ------------------------------------------------------------ agent extension

const warned = new WeakSet<object>();
const scopeWarned = new WeakSet<object>();
/** The workspace a config's commands run for (the wrapper only sees the spawn spec, whose cwd may be a subdirectory). */
const workspaceOf = new WeakMap<object, string>();
const shellStart = new WeakMap<object, number>();

/** Proxy decisions since `since` for this config (blocked hosts are reported back to the model). */
export function blockedSince(cfg: HarnessConfig, since: number): ProxyLogEntry[] {
  const sb = sandboxConfig(cfg);
  const h = proxies.get(JSON.stringify([sb.allowDomains, sb.upstreamProxy]));
  return h ? h.proxy.log.filter((l) => !l.allowed && l.ts >= since) : [];
}

registerAgentExtension({
  id: 'ws3-sandbox',
  onRunStart(a) {
    // N36 SAC1: project settings that would have loosened the sandbox were ignored; say so on every surface, once per run
    const clamped = a.depth === 0 ? (a.config.trust?.clamped ?? []) : [];
    if (clamped.length) {
      a.notice('warn', `project config ignored (it cannot loosen sandbox, network or approval settings): ${clamped.join('; ')}. To allow it for this workspace, run \`tug sandbox trust-project\` (user scope).`);
      for (const c of clamped) recordSecurityEvent(a, { type: 'policy_violation', category: 'project_config', decision: 'override', by: 'config', reason: c });
    }
    const want = requestedRunner(a.config);
    // v1.8 T432: a write scope the sandbox cannot narrow to directories (a leading wildcard, a negation): say so once
    const scope = writeScopeOf(a.config);
    if (scope && want !== 'none' && !scopeWarned.has(a.config)) {
      scopeWarned.add(a.config);
      const r = resolveWriteScope(a.workspace, scope.globs, scope.root ?? a.workspace);
      if (!r.narrowable) a.notice('warn', `sandbox: this agent's write scope (${scope.globs.join(', ')}) cannot be narrowed to directories (${r.notes.filter((n) => /not narrowable/.test(n)).join('; ')}): its commands can write the whole workspace, and only the permission policy refuses the writes it detects. Use globs with a literal directory prefix (docs/**) to have the sandbox enforce it.`);
    }
    if (want === 'none' || want === 'docker' || warned.has(a.config)) return;
    const sel = selectRunner(a.config);
    warned.add(a.config);
    if (sel.unavailable) {
      const failClosed = want !== 'auto' || sandboxConfig(a.config).required;
      a.notice('warn', `sandbox: ${sel.unavailable}; ${failClosed ? 'commands will be refused' : 'commands run UNSANDBOXED'}`);
    } else if (a.depth === 0) {
      // N30 first-run notice: what the default sandbox allows, and the opt-out.
      const st = sandboxStatus(a.config);
      a.notice('info', `${st.summary}.${st.network !== 'host' ? ' Set sandbox.network: "host" to give commands unrestricted network access, or add hosts to sandbox.allowDomains.' : ''}`);
    }
  },
  async onSessionEnd(a) {
    // R1 (B): a session's background jobs end with it, `persist: true` included, unless shell.processLifetime is 'off'.
    if (a.depth !== 0 || a.config.shell.processLifetime === 'off') return;
    const { killJob, listJobs } = await import('../jobs/manager.js');
    const left = listJobs(a.sessionId).filter((j) => j.status === 'running');
    await Promise.all(left.map((j) => killJob(j).catch(() => false)));
    if (left.length) a.journal({ type: 'jobs_ended_with_session', jobs: left.map((j) => j.id) });
  },
  beforeShell(a) {
    workspaceOf.set(a.config, a.workspace);
    shellStart.set(a.agent as object, Date.now());
  },
  afterTool(a, call) {
    if (call.tool !== 'bash') return;
    const since = shellStart.get(a.agent as object);
    if (since === undefined) return;
    const blocked = [...new Set(blockedSince(a.config, since).map((b) => `${b.host} (${b.reason})`))];
    if (blocked.length) recordSecurityEvent(a, { type: 'sandbox', category: 'network', decision: 'block', by: 'sandbox', reason: `network access blocked: ${blocked.join(', ')}`, tool: call.tool });
    if (blocked.length) return `[sandbox] network access blocked: ${blocked.join(', ')}. Only sandbox.allowDomains are reachable; ask the user if one of these is needed.`;
  },
});
