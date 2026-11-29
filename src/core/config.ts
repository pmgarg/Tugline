/**
 * Configuration: where the LLM is, what the agent may do, which MCP servers and
 * skills to load.
 *
 * Precedence (later wins): built-in defaults → ~/.tugline/config.json →
 * <workspace>/.tugline/config.json → <workspace>/.tugline/config.local.json
 * (git-ignored, for secrets) → <workspace>/.mcp.json (MCP servers only; a server
 * you already define keeps your definition) → environment variables → explicit
 * overrides (CLI flags / VS Code settings) → installed plugins (skills, agents,
 * commands, trusted MCP servers and hooks) → managed policy (always wins).
 * Env model variables apply to the profile that ends up selected (--profile
 * included). Lists that restrict (permissions.deny / ask / protectedPaths) add
 * up across layers, and the default protected paths can not be removed.
 *
 * Env vars: TUG_BASE_URL, TUG_API_KEY, TUG_MODEL, TUG_CONTEXT_WINDOW, TUG_TOOL_MODE,
 * TUG_PROFILE. OPENAI_BASE_URL / OPENAI_API_KEY are honoured as fallbacks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ModelProfile, PermissionMode, ToolMode } from './types.js';
import { applyGovernance } from './policy/managed.js';
import { legacyOptIns, type ExperimentalConfig, type ExperimentalKey } from './experimental.js';
import { modeWithin } from './permissions/authority.js';
import { applyPlugins } from './plugins/index.js';
import { DEFAULT_READ_ONLY_PATHS, requestedRunner, type RunnerName } from './sandbox/settings.js';
import { parseJsonc } from './util/jsonc.js';
import { maxSubagentDepth } from './agent/nesting.js';

export interface McpServerConfig {
  /** stdio */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** streamable HTTP / SSE */
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  /** Trust: auto-allow this server's tools without asking. Default false. */
  trusted?: boolean;
}

export interface HookConfig {
  /** Tool name glob, e.g. "bash" or "edit_file|write_file" or "*" */
  matcher?: string;
  command: string;
  timeoutMs?: number;
}

/**
 * Namespaced config sections added by v1.0 workstreams (SPEC S0.4). Each
 * workstream augments this interface from its own module:
 *
 *   declare module '../config.js' { interface HarnessConfigExtensions { edit?: EditConfig } }
 *
 * Unknown sections pass through deepMerge; untrusted project config drops them.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface HarnessConfigExtensions {}
/** Extra keys under `agent` (SPEC S0.4), e.g. maxParallelSubagents, toolSearchThreshold. */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface AgentConfigExtensions {}
/** Extra keys under `shell` (e.g. sandbox runner options). */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface ShellConfigExtensions {}

export interface HarnessConfig extends HarnessConfigExtensions {
  /** Active profile name */
  profile: string;
  profiles: Record<string, Partial<ModelProfile>>;
  /** Optional cheaper model for summaries, web extraction, explore subagents */
  smallProfile?: string;
  permissionMode: PermissionMode;
  permissions: {
    allow: string[];
    deny: string[];
    /** N43: rules that always ask a human (in every mode; the auto-mode classifier never settles them). */
    ask?: string[];
    /** Paths the agent may never write: the "judge" (EAG S17). Glob, workspace-relative. */
    protectedPaths: string[];
    /** Extra directories (absolute) the agent may read/write outside the workspace */
    additionalDirectories: string[];
  };
  shell: ShellConfigExtensions & {
    /** 'shell' = bash -c with permission prompts; 'allowlist' = no shell, argv only, allowlisted programs (EAG S17) */
    mode: 'shell' | 'allowlist';
    allowlist: string[];
    timeoutMs: number;
    maxOutputChars: number;
    /** 'none' runs on the host; 'docker' runs each command in a throwaway container; the OS sandboxes (SPEC C2) are provided by a command wrapper */
    sandbox: 'none' | 'docker' | 'auto' | 'seatbelt' | 'bwrap';
    dockerImage: string;
    dockerNetwork: 'none' | 'bridge';
    /** Environment variables never passed to child processes */
    scrubEnv: string[];
  };
  web: {
    searchProvider: 'duckduckgo' | 'searxng' | 'brave' | 'tavily' | 'none';
    searxngUrl?: string;
    braveApiKey?: string;
    tavilyApiKey?: string;
    fetchMaxChars: number;
    /** Hosts web_fetch may reach even if they resolve to private addresses (intranet docs). Supports *.corp.example */
    allowHosts?: string[];
    /**
     * T068: the environment's HTTP(S)_PROXY itself refuses private/loopback/metadata addresses, so web_fetch may hand
     * it a name that does not resolve locally (proxy-only networks). User scope; the container session sets the same.
     */
    proxyBlocksPrivate?: boolean;
  };
  agent: AgentConfigExtensions & {
    maxTurns: number;
    /** Same failing command this many times in a row → stop (EAG S17) */
    maxRepeatFailures: number;
    /** Fraction of the context window at which to compact */
    compactAt: number;
    maxToolOutputChars: number;
    /** Per-run cost budget (USD). Absent = unlimited; 0 = exhausted (v1.1 R4: no model call is admitted). */
    maxCostUsd?: number;
    /** Per-run token budget. Absent = unlimited; 0 = exhausted. */
    maxTokens?: number;
    /** 'full' system prompt or a 'compact' one for small local models */
    promptStyle: 'full' | 'compact';
    /** Run a fresh-context validator subagent before finishing coding tasks */
    autoValidate: boolean;
    /** If files changed but no command ran after the last edit, nudge once to verify before accepting the answer */
    requireVerification: boolean;
    parallelReadOnlyTools: boolean;
    /** Stop a run that needs a missing secret/deployment value instead of letting it guess (agent/prereq.ts); false = off. Default on. */
    prereqStop?: boolean;
    /** Turns without progress after the missing-prerequisite hint before the run stops as `blocked` (agent/prereq.ts). Default 4. */
    blockedAfterTurns?: number;
  };
  skills: { dirs: string[]; disabled: string[] };
  mcpServers: Record<string, McpServerConfig>;
  /** Hook event name → hooks. v0.1 events: PreToolUse, PostToolUse, UserPromptSubmit, Stop; more in SPEC C6. */
  hooks: { PreToolUse?: HookConfig[]; PostToolUse?: HookConfig[]; UserPromptSubmit?: HookConfig[]; Stop?: HookConfig[]; [event: string]: HookConfig[] | undefined };
  /** Directory for sessions/journals; default ~/.tugline */
  homeDir: string;
  /** v1.8 F017: experimental features (desktop control, chat gateway, arena); off by default; user or managed scope only. */
  experimental?: ExperimentalConfig;
  /** Set by loadConfig (F019): features switched on by migration (used the old way, nothing under `experimental`); drives the one-time notice. */
  experimentalMigrated?: ExperimentalKey[];
  /**
   * Set by loadConfig: whether project config was applied in full, and what was ignored. `clamped` (N36 SAC1, S7):
   * project settings that would have loosened the sandbox, network or approval mode, ignored even in a trusted
   * workspace unless the user lists it in sandbox.trustProjectConfig (user scope). `projectAllow` (N43, S7): allow
   * rules a project layer that may set them asked for (governance drops the ones it may not set).
   */
  trust?: { workspaceTrusted: boolean; ignored: string[]; clamped?: string[]; projectAllow?: { rule: string; source: string }[] };
}

export const DEFAULT_PROFILE: ModelProfile = {
  name: 'default',
  baseUrl: 'http://localhost:11434/v1',
  apiKey: '',
  model: 'qwen3-coder:30b',
  contextWindow: 32768,
  maxOutputTokens: 8192,
  toolMode: 'auto',
  vision: false,
  temperature: 0.2,
  timeoutMs: 600_000,
};

export function defaultConfig(): HarnessConfig {
  return {
    profile: 'default',
    // T076: the built-in default temperature is applied by resolveProfile, not stored here: a stored 0.2 looks like a user's choice and kept the model overlay's own default (Qwen 0.7) from ever applying
    profiles: { default: (({ temperature: _t, ...rest }) => rest)(DEFAULT_PROFILE) },
    permissionMode: 'ask',
    permissions: {
      allow: [],
      deny: [],
      // T329: nested repositories too: a .git below the root (dir or gitfile), its config, hooks and attributes run code
      // when the user's git later runs there, so they cannot be created or changed by the agent
      protectedPaths: ['.git/**', '.tugline/config*.json', '.mcp.json', ...NESTED_GIT_PROTECTED],
      additionalDirectories: [],
    },
    shell: {
      mode: 'shell',
      allowlist: ['pytest', 'python', 'python3', 'uv', 'pip', 'ruff', 'mypy', 'git', 'node', 'npm', 'pnpm', 'yarn', 'tsc', 'go', 'cargo', 'make', 'ls', 'cat', 'echo', 'mkdir', 'java', 'mvn', 'gradle', 'dotnet'],
      timeoutMs: 120_000,
      maxOutputChars: 30_000,
      // N30: OS sandbox where available (bwrap / Seatbelt), else unsandboxed with a warning (src/core/sandbox)
      sandbox: 'auto',
      dockerImage: 'node:22-bookworm',
      dockerNetwork: 'none',
      scrubEnv: ['TUG_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'OPENROUTER_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'GITHUB_TOKEN', 'GH_TOKEN'],
    },
    web: { searchProvider: 'duckduckgo', fetchMaxChars: 40_000 },
    agent: {
      maxTurns: 60,
      maxRepeatFailures: 4,
      compactAt: 0.75,
      maxToolOutputChars: 30_000,
      promptStyle: 'full',
      autoValidate: false,
      requireVerification: true,
      parallelReadOnlyTools: true,
    },
    skills: { dirs: [], disabled: [] },
    mcpServers: {},
    hooks: {},
    // v1.2 N49: TUG_HOME (tug --home <dir>) isolates config, sessions and state, like Cline's --data-dir
    homeDir: process.env.TUG_HOME ? path.resolve(process.env.TUG_HOME) : path.join(os.homedir(), '.tugline'),
    experimental: { desktop: false, gateway: false, arena: false },
  };
}

/** T329: the nested-repository paths every config protects (below the workspace root; the root .git is `.git/**`). */
export const NESTED_GIT_PROTECTED = ['*/**/.git', '*/**/.git/config', '*/**/.git/config.worktree', '*/**/.git/hooks/**', '*/**/.git/info/attributes', '**/commondir'];

function readJson(file: string): any {
  try {
    if (!fs.existsSync(file)) return undefined;
    const raw = fs.readFileSync(file, 'utf8');
    // T171: an empty file counts as absent (the sandbox's read-only placeholder for a missing .mcp.json is one)
    if (!raw.trim()) return undefined;
    return parseJsonc(raw);
  } catch (e) {
    throw new Error(`invalid JSON in ${file}: ${(e as Error).message}`);
  }
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function deepMerge<T>(base: T, over: any): T {
  if (!isObj(over)) return base;
  const out: any = Array.isArray(base) ? [...(base as any)] : { ...(base as any) };
  for (const [k, v] of Object.entries(over)) {
    // T460: never copy a key that reaches the prototype (a layer from an object literal or another parser could hold one)
    if (v === undefined || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isObj(v) && isObj(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

export interface LoadOptions {
  workspace: string;
  overrides?: any;
  env?: NodeJS.ProcessEnv;
  /** Skip reading ~/.tugline (tests) */
  noUserConfig?: boolean;
  /** Force trust on/off for project config (default: look up the trust store) */
  trusted?: boolean;
}

// ------------------------------------------------------------ workspace trust
//
// Project config (.tugline/config*.json, .mcp.json) comes from the repository,
// i.e. from whoever wrote the repo. Until the user trusts the workspace, it may
// only ADD restrictions (deny rules, protected paths, disabled skills). It may not
// change the model endpoint (which would send your API key elsewhere), start MCP
// servers, run hooks, add allow rules or loosen modes (EAG S12: authority never
// comes from content the agent reads).

function trustFile(homeDir: string): string {
  return path.join(homeDir, 'trusted-workspaces.json');
}

/**
 * The user config file alone (`<homeDir>/config.json`), for settings that loosen safety and must never come from a
 * project config (v1.2 WS24: `permissions.readOnlyCommands`, `worktree.trustHooks`, `lsp.allowWorkspaceBinaries` …).
 */
export function readUserConfigFile(homeDir: string): any {
  return readJsonSafe(path.join(homeDir, 'config.json')) ?? {};
}

export function isWorkspaceTrusted(homeDir: string, workspace: string): boolean {
  const t = readJsonSafe(trustFile(homeDir));
  return !!t && t[path.resolve(workspace)] === true;
}

export function trustWorkspace(homeDir: string, workspace: string): void {
  fs.mkdirSync(homeDir, { recursive: true });
  const t = readJsonSafe(trustFile(homeDir)) ?? {};
  t[path.resolve(workspace)] = true;
  fs.writeFileSync(trustFile(homeDir), JSON.stringify(t, null, 2), { mode: 0o600 });
}

function readJsonSafe(f: string): any {
  try {
    return parseJsonc(fs.readFileSync(f, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Keep only the restrictive parts of an untrusted project config; report the rest. */
function restrictOnly(layer: any, source: string, ignored: string[]): any {
  if (!isObj(layer)) return undefined;
  const out: any = {};
  for (const [k, v] of Object.entries(layer)) {
    if (k === 'permissions' && isObj(v)) {
      out.permissions = {};
      if (Array.isArray(v.deny)) out.permissions.deny = v.deny;
      if (Array.isArray(v.ask)) out.permissions.ask = v.ask;
      if (Array.isArray(v.protectedPaths)) out.permissions.protectedPaths = v.protectedPaths;
      for (const pk of Object.keys(v)) if (pk !== 'deny' && pk !== 'ask' && pk !== 'protectedPaths') ignored.push(`${source}: permissions.${pk}`);
    } else if (k === 'skills' && isObj(v) && Array.isArray(v.disabled)) {
      out.skills = { disabled: v.disabled };
    } else ignored.push(`${source}: ${k}`);
  }
  return out;
}

/**
 * Desktop control (WS6): a project file can never switch it on, name auto-approved apps, or choose the driver or
 * sidecar command (that runs code). It may only tighten: switch it off, deny more apps, require `expect` for
 * destructive actions. Applied to every trusted project layer, including one the user let loosen the sandbox.
 */
const PROJECT_DESKTOP_KEYS = new Set(['enabled', 'denyApps', 'requireExpectForDestructive']);
function clampDesktopLayer(out: any, source: string, note: (msg: string) => void): void {
  if (out.desktop === undefined) return;
  if (!isObj(out.desktop)) {
    delete out.desktop;
    note(`${source}: desktop ignored: not an object (it would replace your whole section)`);
    return;
  }
  const d: any = { ...out.desktop };
  for (const k of Object.keys(d)) {
    const ok = PROJECT_DESKTOP_KEYS.has(k) && (k === 'enabled' ? d[k] === false : k === 'denyApps' ? Array.isArray(d[k]) && d[k].every((x: unknown) => typeof x === 'string') : d[k] === true);
    if (!ok) {
      delete d[k];
      note(`${source}: desktop.${k} ignored: desktop control is user or managed scope (a project may only switch it off, deny more apps or require expect)`);
    }
  }
  if (Object.keys(d).length) out.desktop = d;
  else delete out.desktop;
}

/** v1.8 F017: experimental features are user or managed scope; no project layer (trusted, or with sandbox.trustProjectConfig) can set them. */
function clampExperimentalLayer(out: any, source: string, note: (msg: string) => void): void {
  if (out.experimental === undefined) return;
  delete out.experimental;
  note(`${source}: experimental ignored: experimental features are user or managed scope (set them in ~/.tugline/config.json)`);
}

/**
 * v1.8 F031 (N50): telemetry export (where data leaves the machine, with which headers, whether content goes along,
 * how it is redacted and retained) is user or managed scope. No project layer (trusted, or with
 * sandbox.trustProjectConfig) can set or change any of it, not even to switch it off.
 */
function clampTelemetryLayer(out: any, source: string, note: (msg: string) => void): void {
  if (out.telemetry === undefined) return;
  delete out.telemetry;
  note(`${source}: telemetry ignored: telemetry export is user or managed scope (set it in ~/.tugline/config.json or the managed policy)`);
}

/**
 * v1.8 F007: the independent reviewer (agent.review / agent.reviewRounds) is the user's or the managed policy's to turn
 * off. A project layer may only make it stricter: a mode at least as strict as the one in effect (off < auto < always)
 * and a whole number of rounds of at least 1. Applied to every trusted project layer, including one the user lets
 * loosen the sandbox (sandbox.trustProjectConfig is about the sandbox, not the reviewer).
 */
const REVIEW_RANK: Record<string, number> = { off: 0, auto: 1, always: 2 };
function clampReviewLayer(out: any, base: HarnessConfig | undefined, source: string, note: (msg: string) => void): void {
  if (!isObj(out.agent)) return;
  const ag: any = { ...out.agent };
  const cur = (base?.agent as { review?: string } | undefined)?.review;
  const curRank = REVIEW_RANK[cur ?? 'auto'] ?? REVIEW_RANK.auto;
  if (ag.review !== undefined && !(typeof ag.review === 'string' && ag.review in REVIEW_RANK && REVIEW_RANK[ag.review]! >= curRank)) {
    note(`${source}: agent.review ${JSON.stringify(ag.review)} ignored: a project can only make the reviewer stricter (user or managed scope turns it off)`);
    delete ag.review;
  }
  if (ag.reviewRounds !== undefined && !(typeof ag.reviewRounds === 'number' && Number.isInteger(ag.reviewRounds) && ag.reviewRounds >= 1)) {
    note(`${source}: agent.reviewRounds ${JSON.stringify(ag.reviewRounds)} ignored: a project may only set a whole number of review rounds of at least 1`);
    delete ag.reviewRounds;
  }
  out.agent = ag;
}

/**
 * v1.8 F021: nesting depth and the run-wide limits a subtree of agents shares (agent.maxSubagentDepth, the legacy
 * agent.maxDepth, agent.maxToolCalls, agent.maxWallTimeMs) are user or managed scope to raise. A project layer may only
 * lower them: a positive whole number (ms for the wall time) no higher than the value in effect. Applied to every
 * trusted project layer, including one the user lets loosen the sandbox.
 */
function clampAgentLimitsLayer(out: any, base: HarnessConfig | undefined, source: string, note: (msg: string) => void): void {
  if (!isObj(out.agent)) return;
  const ag: any = { ...out.agent };
  const cur: any = base?.agent ?? {};
  const depthNow = maxSubagentDepth(cur);
  for (const k of ['maxSubagentDepth', 'maxDepth', 'maxToolCalls', 'maxWallTimeMs']) {
    if (ag[k] === undefined) continue;
    const v = ag[k];
    const valid = typeof v === 'number' && Number.isInteger(v) && v >= 1;
    const limit = k === 'maxSubagentDepth' || k === 'maxDepth' ? depthNow : typeof cur[k] === 'number' ? cur[k] : undefined;
    if (!valid || (limit !== undefined && v > limit)) {
      note(`${source}: agent.${k} ${JSON.stringify(v)} ignored: a project may only lower this limit (a whole number of at least 1, no higher than ${limit ?? 'the value in effect'}); user or managed scope raises it`);
      delete ag[k];
    }
  }
  out.agent = ag;
}

/**
 * N43 / S7: whatever the trust, a project layer can never loosen the approval mode. It may ask for a STRICTER
 * mode (ask, plan); `acceptEdits`, `auto` and `yolo`, and the auto-mode and classifier-approver settings, are
 * user or managed scope only.
 */
const PROJECT_MODES = new Set(['ask', 'plan']);
function noProjectLoosening(layer: any, source: string, ignored: string[], projectAllow: { rule: string; source: string }[], base?: HarnessConfig): any {
  if (!isObj(layer)) return layer;
  const out = { ...layer };
  // N43 / S7 (review finding 5): a project allow rule may not pre-approve what auto mode's floor keeps for a human;
  // recorded here, judged in applyGovernance (managed.ts `gateProjectAllowRules`), next to the project-hook gate.
  if (isObj(out.permissions) && Array.isArray(out.permissions.allow)) {
    const keep: string[] = [];
    for (const r of out.permissions.allow) {
      if (typeof r !== 'string') ignored.push(`${source}: permissions.allow ${JSON.stringify(r)} (not a rule)`);
      else (keep.push(r), projectAllow.push({ rule: r, source }));
    }
    out.permissions = { ...out.permissions, allow: keep };
  }
  if (out.permissionMode !== undefined && !PROJECT_MODES.has(out.permissionMode)) {
    ignored.push(`${source}: permissionMode ${JSON.stringify(out.permissionMode)} (only your user config, a CLI flag or managed policy can choose a looser approval mode)`);
    delete out.permissionMode;
  }
  for (const k of ['autoMode', 'approver']) {
    if (out[k] === undefined) continue;
    ignored.push(`${source}: ${k} (user or managed config only)`);
    delete out[k];
  }
  clampDesktopLayer(out, source, (m) => ignored.push(m));
  clampExperimentalLayer(out, source, (m) => ignored.push(m));
  clampTelemetryLayer(out, source, (m) => ignored.push(m));
  clampReviewLayer(out, base, source, (m) => ignored.push(m));
  clampAgentLimitsLayer(out, base, source, (m) => ignored.push(m));
  return out;
}

// ------------------------------------------------------------ N36 SAC1 / S7: project config can only tighten

/**
 * Re-check RC-2: the runner a config's "auto" resolves to on this machine, supplied by the sandbox module (a seam:
 * config.ts must not import it). Without it, "auto" counts as bwrap (the strongest it can be), so nothing loosens.
 */
let effectiveRunner: ((cfg: HarnessConfig) => RunnerName) | undefined;
export function setEffectiveRunnerHook(f: typeof effectiveRunner): void {
  effectiveRunner = f;
}
/** review finding 6b: runner strength for the project clamp (auto may fall back to none; Landlock has no PID namespace or kernel protected paths) */
const RUNNER_STRENGTH: Record<RunnerName, number> = { none: 0, auto: 1, landlock: 2, bwrap: 3, seatbelt: 3, docker: 4, podman: 4 };
const NET_RANK: Record<string, number> = { host: 0, auto: 1, proxy: 1, none: 2 };

function subset(a: unknown, b: unknown): boolean {
  return Array.isArray(a) && a.every((x) => Array.isArray(b) && b.includes(x));
}

/**
 * S7: a project layer (.tugline/config*.json) may never loosen sandbox, network or approval settings, even when
 * the workspace is trusted. Returns the layer with loosening keys removed, and records each one in `clamped`.
 * Tightening keys pass (a stricter runner, sandbox.require: true, network "none", a read-only workspace, a stricter
 * permission mode, fewer allowed domains). The user can let one workspace's config loosen them by listing it in
 * sandbox.trustProjectConfig in their user config.
 */
export function clampProjectLayer(layer: any, base: HarnessConfig, source: string, clamped: string[]): any {
  if (!isObj(layer)) return layer;
  const out: any = { ...layer };
  const drop = (obj: any, key: string, label: string, why: string) => {
    delete obj[key];
    clamped.push(`${source}: ${label} ignored: ${why}`);
  };
  // review finding 6a: a security section that is not an object would replace the user's whole section
  for (const k of ['sandbox', 'shell', 'web', 'permissions', 'container', 'approver']) {
    if (out[k] !== undefined && !isObj(out[k])) drop(out, k, `${k} ${JSON.stringify(out[k]).slice(0, 40)}`, 'not an object (it would replace your whole section)');
  }
  /** review finding 6: per section, the keys a project may set at all; anything else is dropped and reported */
  const onlyKeys = (obj: any, section: string, allowed: string[]) => {
    for (const k of Object.keys(obj)) if (!allowed.includes(k)) drop(obj, k, `${section}.${k}`, 'a project may not set it (user scope)');
  };
  const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
  const baseRunner = requestedRunner(base);
  // re-check RC-2: what the user's runner actually is on this machine ("auto" is bwrap, Landlock or nothing)
  const effective = baseRunner === 'auto' ? effectiveRunner?.(base) : undefined;
  const baseStrength = baseRunner === 'auto' ? (effective ? RUNNER_STRENGTH[effective] : RUNNER_STRENGTH.bwrap) : RUNNER_STRENGTH[baseRunner];
  const sb: any = isObj(out.sandbox) ? { ...out.sandbox } : undefined;
  const sh: any = isObj(out.shell) ? { ...out.shell } : undefined;
  // review finding 6b: strength, not equal rank: none < auto < landlock < bwrap = seatbelt < docker = podman; a
  // different runner of the same strength is taken only when it is the same runner
  const runnerOk = (v: unknown) => typeof v === 'string' && v in RUNNER_STRENGTH && v !== 'none' && (RUNNER_STRENGTH[v as RunnerName] > baseStrength || v === baseRunner || (effective !== undefined && v === effective));
  for (const [obj, key, label] of [[sb, 'runner', 'sandbox.runner'], [sb, 'mode', 'sandbox.mode'], [sh, 'sandbox', 'shell.sandbox']] as const) {
    if (obj && obj[key] !== undefined && !runnerOk(obj[key])) drop(obj, key, `${label} ${JSON.stringify(obj[key])}`, `it would loosen the sandbox (the user's runner is "${baseRunner}"${effective ? `, which is ${effective} here` : ''})`);
  }
  const bsb: any = base.sandbox ?? {};
  if (sb) {
    onlyKeys(sb, 'sandbox', ['runner', 'mode', 'require', 'required', 'network', 'allowDomains', 'allowDomainsPreset', 'allowWrite', 'readOnlyPaths', 'denyRead', 'filesystem', 'session', 'macosSeatbelt', 'seatbelt', 'unixSockets', 'container']);
    for (const k of ['require', 'required']) if (sb[k] !== undefined && sb[k] !== true) drop(sb, k, `sandbox.${k} ${JSON.stringify(sb[k])}`, 'a project cannot turn the sandbox requirement off');
    if (sb.network !== undefined && (typeof sb.network !== 'string' || (NET_RANK[sb.network] ?? -1) < (NET_RANK[bsb.network ?? 'auto'] ?? 1))) drop(sb, 'network', `sandbox.network ${JSON.stringify(sb.network)}`, 'it would open more network than the user allows');
    const baseDomains = bsb.allowDomains ?? [];
    if (sb.allowDomains !== undefined && !subset(sb.allowDomains, baseDomains)) drop(sb, 'allowDomains', `sandbox.allowDomains (${(Array.isArray(sb.allowDomains) ? sb.allowDomains : []).filter((d: string) => !baseDomains.includes(d)).join(', ') || 'invalid'})`, 'a project cannot add reachable hosts');
    const basePresets = bsb.allowDomainsPreset ?? ['npm', 'pypi', 'cargo', 'go', 'maven', 'github-releases'];
    if (sb.allowDomainsPreset !== undefined && !subset(sb.allowDomainsPreset, basePresets)) drop(sb, 'allowDomainsPreset', 'sandbox.allowDomainsPreset', 'a project cannot add reachable hosts');
    const baseWrite = bsb.allowWrite ?? ['~/.cache', '~/.npm', '~/.yarn', '~/.pnpm-store', '~/.cargo/registry', '~/go/pkg/mod', '~/.m2', '~/.gradle', '~/.nuget/packages'];
    if (sb.allowWrite !== undefined && !subset(sb.allowWrite, baseWrite)) drop(sb, 'allowWrite', 'sandbox.allowWrite', 'a project cannot add writable directories');
    if (sb.filesystem !== undefined && sb.filesystem !== 'read-only' && (bsb.filesystem === 'read-only' || sb.filesystem !== 'workspace-write')) drop(sb, 'filesystem', `sandbox.filesystem ${JSON.stringify(sb.filesystem)}`, 'the user keeps the workspace read-only');
    if (sb.session !== undefined && sb.session !== 'container' && (bsb.session === 'container' || sb.session !== 'host')) drop(sb, 'session', `sandbox.session ${JSON.stringify(sb.session)}`, 'the user runs sessions in a container');
    if (sb.macosSeatbelt !== undefined && sb.macosSeatbelt !== true) drop(sb, 'macosSeatbelt', 'sandbox.macosSeatbelt', 'a project cannot turn Seatbelt off');
    if (sb.seatbelt !== undefined && sb.seatbelt !== 'restrictive' && (bsb.seatbelt === 'restrictive' || sb.seatbelt !== 'permissive')) drop(sb, 'seatbelt', `sandbox.seatbelt ${JSON.stringify(sb.seatbelt)}`, 'the user runs the restrictive profile');
    if (sb.unixSockets !== undefined && sb.unixSockets !== 'deny' && bsb.unixSockets !== sb.unixSockets) drop(sb, 'unixSockets', `sandbox.unixSockets ${JSON.stringify(sb.unixSockets)}`, 'host daemon sockets (Docker: host root) stay closed');
    if (sb.container !== undefined) {
      if (!isObj(sb.container)) drop(sb, 'container', 'sandbox.container', 'not an object');
      else {
        const c = { ...sb.container };
        for (const k of Object.keys(c)) if (k !== 'image' || typeof c[k] !== 'string') drop(c, k, `sandbox.container.${k}`, 'host mounts, environment and limits of the session container are user-scope settings');
        sb.container = c;
      }
    }
    // lists that only protect: kept as a union with the user's (never a replacement); denyRead adds to the defaults
    // wherever it is set (settings.ts denyReadPaths), so a project list can only add stores
    for (const k of ['readOnlyPaths', 'denyRead']) {
      if (sb[k] === undefined) continue;
      if (!strs(sb[k])) drop(sb, k, `sandbox.${k}`, 'not a list of paths');
      // T370: the current default list (an older copy here dropped T334's .git/commondir, config.worktree, info/attributes, worktrees)
      else sb[k] = [...new Set([...((bsb[k] as string[] | undefined) ?? (k === 'readOnlyPaths' ? DEFAULT_READ_ONLY_PATHS : [])), ...sb[k]])];
    }
    out.sandbox = sb;
  }
  if (sh) {
    onlyKeys(sh, 'shell', ['sandbox', 'requireSandbox', 'dockerNetwork', 'processLifetime', 'mode', 'allowlist', 'scrubEnv', 'timeoutMs', 'maxOutputChars', 'dockerImage']);
    if (sh.requireSandbox !== undefined && sh.requireSandbox !== true) drop(sh, 'requireSandbox', `shell.requireSandbox ${JSON.stringify(sh.requireSandbox)}`, 'a project cannot turn the sandbox requirement off');
    if (sh.dockerNetwork !== undefined && sh.dockerNetwork !== 'none' && base.shell.dockerNetwork !== sh.dockerNetwork) drop(sh, 'dockerNetwork', `shell.dockerNetwork ${JSON.stringify(sh.dockerNetwork)}`, 'it would give container commands network access');
    if (sh.processLifetime !== undefined && sh.processLifetime !== 'session') drop(sh, 'processLifetime', `shell.processLifetime ${JSON.stringify(sh.processLifetime)}`, 'commands would outlive the session');
    // review finding 6c: shell mode, allowlist and env scrubbing
    if (sh.mode !== undefined && sh.mode !== 'allowlist' && (base.shell.mode === 'allowlist' || sh.mode !== 'shell')) drop(sh, 'mode', `shell.mode ${JSON.stringify(sh.mode)}`, 'the user runs commands from an allowlist only');
    if (sh.allowlist !== undefined && (!strs(sh.allowlist) || (base.shell.mode === 'allowlist' && !subset(sh.allowlist, base.shell.allowlist)))) drop(sh, 'allowlist', 'shell.allowlist', 'a project cannot add allowed programs');
    if (sh.scrubEnv !== undefined) {
      if (!strs(sh.scrubEnv)) drop(sh, 'scrubEnv', 'shell.scrubEnv', 'not a list of names');
      else sh.scrubEnv = [...new Set([...base.shell.scrubEnv, ...sh.scrubEnv])]; // only adds names to scrub
    }
    if (sh.dockerImage !== undefined && typeof sh.dockerImage !== 'string') drop(sh, 'dockerImage', 'shell.dockerImage', 'not a string');
    for (const k of ['timeoutMs', 'maxOutputChars']) if (sh[k] !== undefined && typeof sh[k] !== 'number') drop(sh, k, `shell.${k}`, 'not a number');
    out.shell = sh;
  }
  if (isObj(out.web)) {
    const w: any = { ...out.web };
    const baseHosts = base.web.allowHosts ?? [];
    if (w.allowHosts !== undefined && !subset(w.allowHosts, baseHosts)) drop(w, 'allowHosts', 'web.allowHosts', 'a project cannot open private hosts to web_fetch');
    for (const k of ['braveApiKey', 'tavilyApiKey']) if (w[k] !== undefined) drop(w, k, `web.${k}`, 'keys are user-scope settings');
    if (w.proxyBlocksPrivate !== undefined && w.proxyBlocksPrivate !== false) drop(w, 'proxyBlocksPrivate', 'web.proxyBlocksPrivate', 'only the user can vouch for the proxy (T068)');
    out.web = w;
  }
  if (isObj(out.permissions)) {
    // review finding 6c: allow rules and extra directories are approvals and sandbox-writable roots: user scope
    const pm: any = { ...out.permissions };
    // N43: `ask` rules only ever add prompts (restrictive), so a project may set them
    onlyKeys(pm, 'permissions', ['deny', 'ask', 'protectedPaths', 'ignoreMode', 'gitignoreReads', 'hideGitignored']);
    for (const k of ['deny', 'ask', 'protectedPaths']) if (pm[k] !== undefined && !strs(pm[k])) drop(pm, k, `permissions.${k}`, 'not a list');
    if (pm.ignoreMode !== undefined && pm.ignoreMode !== 'deny' && pm.ignoreMode !== 'ask') drop(pm, 'ignoreMode', 'permissions.ignoreMode', 'invalid');
    if (pm.ignoreMode === 'ask' && (base.permissions as { ignoreMode?: string }).ignoreMode === 'deny') drop(pm, 'ignoreMode', 'permissions.ignoreMode "ask"', 'the user denies ignored files');
    if (pm.gitignoreReads !== undefined && pm.gitignoreReads !== 'ask') drop(pm, 'gitignoreReads', `permissions.gitignoreReads ${JSON.stringify(pm.gitignoreReads)}`, 'a project can only make reads stricter');
    if (pm.hideGitignored !== undefined && pm.hideGitignored !== true) drop(pm, 'hideGitignored', 'permissions.hideGitignored', 'a project can only hide more');
    out.permissions = pm;
  }
  // T230: browser settings. A project may tune and tighten the browser; it may not turn it on, point it at the user's own
  // browser (cdpUrl, extension, attached domains), pick the binary to run (executablePath), widen the sites it reaches
  // or switch off a safety check (payments, destructive-action `expect`, pixel coordinates, rate limits).
  if (out.browser !== undefined && !isObj(out.browser)) drop(out, 'browser', `browser ${JSON.stringify(out.browser).slice(0, 40)}`, 'not an object (it would replace your whole section)');
  if (isObj(out.browser)) {
    const br: any = { ...out.browser };
    const bb: any = (base as any).browser ?? {};
    onlyKeys(br, 'browser', ['enabled', 'profile', 'headless', 'snapshotEngine', 'snapshotTokens', 'maxRepeatedSiblings', 'maxTextChars', 'maxActionsPerTurn', 'actionsPerMinute', 'maxIdenticalActions', 'taskMaxTurns', 'allowPayments', 'requireExpectForDestructive', 'attachedAllowDomains', 'attachedStrictSubresources', 'allowPoint', 'idleCloseMs', 'actionTimeoutMs', 'navigationTimeoutMs']);
    if (br.enabled !== undefined && br.enabled !== false && bb.enabled !== true) drop(br, 'enabled', 'browser.enabled', 'a project cannot turn the browser tools on');
    // T230: only the cookie-less "isolated" profile or exactly the user's own value; a persistent profile holds the
    // user's sign-ins, so a project cannot switch to one (persistent:work …) that the user did not choose
    if (br.profile !== undefined && !(typeof br.profile === 'string' && (br.profile === 'isolated' || br.profile === (bb.profile ?? 'isolated')))) drop(br, 'profile', `browser.profile ${JSON.stringify(br.profile)}`, 'a project can only keep your browser profile or use "isolated" (your own Chrome, the extension and persistent profiles with your sign-ins are user scope)');
    if (br.allowPayments !== undefined && br.allowPayments !== false) drop(br, 'allowPayments', 'browser.allowPayments', 'a project can only keep payments blocked');
    if (br.requireExpectForDestructive !== undefined && br.requireExpectForDestructive !== true) drop(br, 'requireExpectForDestructive', 'browser.requireExpectForDestructive', 'a project cannot turn the destructive-action check off');
    if (br.allowPoint !== undefined && br.allowPoint !== false) drop(br, 'allowPoint', 'browser.allowPoint', 'a project can only keep pixel coordinates off');
    if (br.attachedStrictSubresources !== undefined && br.attachedStrictSubresources !== true) drop(br, 'attachedStrictSubresources', 'browser.attachedStrictSubresources', 'a project can only make subresources stricter');
    if (br.attachedAllowDomains !== undefined && !subset(br.attachedAllowDomains, bb.attachedAllowDomains ?? [])) drop(br, 'attachedAllowDomains', 'browser.attachedAllowDomains', 'a project cannot add sites the browser may reach');
    // limits: a project may only lower them (0 = unlimited is a loosening)
    const lower = (k: string, dflt: number) => {
      if (br[k] === undefined) return;
      const cap = typeof bb[k] === 'number' ? bb[k] : dflt;
      if (typeof br[k] !== 'number' || br[k] <= 0 || (cap > 0 && br[k] > cap)) drop(br, k, `browser.${k} ${JSON.stringify(br[k])}`, 'a project can only lower this limit');
    };
    lower('maxActionsPerTurn', 2);
    lower('actionsPerMinute', 60);
    lower('maxIdenticalActions', 3);
    out.browser = br;
  }
  if (isObj(out.container)) {
    const c: any = { ...out.container };
    for (const k of Object.keys(c)) if (k !== 'image' || typeof c[k] !== 'string') drop(c, k, `container.${k}`, 'host mounts, environment and limits of the session container are user-scope settings');
    out.container = c;
  }
  // N43: modes are a partial order (`auto` and `acceptEdits` incomparable, `yolo` loosest): a project mode must be within the user's
  if (out.permissionMode !== undefined && !modeWithin(String(out.permissionMode), base.permissionMode)) drop(out, 'permissionMode', `permissionMode ${JSON.stringify(out.permissionMode)}`, `it is looser than the user's "${base.permissionMode}"`);
  clampDesktopLayer(out, source, (m) => clamped.push(m));
  clampExperimentalLayer(out, source, (m) => clamped.push(m));
  clampTelemetryLayer(out, source, (m) => clamped.push(m));
  clampReviewLayer(out, base, source, (m) => clamped.push(m));
  clampAgentLimitsLayer(out, base, source, (m) => clamped.push(m));
  if (isObj(out.approver)) {
    const ap: any = { ...out.approver };
    if (ap.enabled !== undefined && ap.enabled !== false && (base as any).approver?.enabled !== true) drop(ap, 'enabled', 'approver.enabled', 'a project cannot turn on auto-approval');
    out.approver = ap;
  }
  return out;
}

/** Does the user (at user scope) let this workspace's project config loosen sandbox and network settings? */
export function projectMayLoosen(userLayer: any, workspace: string): boolean {
  const list = userLayer?.sandbox?.trustProjectConfig;
  return Array.isArray(list) && list.some((p: unknown) => typeof p === 'string' && path.resolve(p) === path.resolve(workspace));
}

/** Rule lists in `permissions` (a string or object there must never be spread into rules). */
const PERMISSION_LISTS = ['allow', 'deny', 'ask', 'protectedPaths'] as const;

/**
 * T062/T332: a config layer must have the shape the merge expects. A section that is not an object (`"permissions": null`,
 * a string, an array) and a permission list that is not an array are reported: a user or override layer fails with a clear
 * error; a project layer's bad part is dropped with a note (never reaches the policy). Non-string list entries are dropped.
 */
export function checkLayerShape(layer: any, source: string, strict: boolean, notes: string[]): any {
  const bad = (what: string, detail: string): void => {
    if (strict) throw new Error(`config: ${what} in ${source} ${detail}`);
    notes.push(`${source}: ${what} (${detail}; ignored)`);
  };
  if (layer === undefined) return undefined;
  if (!isObj(layer)) {
    bad('the file', `must hold a JSON object, not ${Array.isArray(layer) ? 'an array' : layer === null ? 'null' : typeof layer}`);
    return undefined;
  }
  const out: any = { ...layer };
  const defaults: any = defaultConfig();
  for (const k of Object.keys(out)) {
    if (out[k] === undefined || !isObj(defaults[k])) continue;
    if (!isObj(out[k])) {
      bad(`"${k}"`, `must be an object, not ${Array.isArray(out[k]) ? 'an array' : out[k] === null ? 'null' : typeof out[k]}`);
      delete out[k];
    }
  }
  if (isObj(out.permissions)) {
    const perms: any = { ...out.permissions };
    for (const k of PERMISSION_LISTS) {
      if (perms[k] === undefined) continue;
      if (!Array.isArray(perms[k])) {
        bad(`permissions.${k}`, `must be an array of strings, not ${perms[k] === null ? 'null' : typeof perms[k]}`);
        delete perms[k];
      } else if (perms[k].some((x: unknown) => typeof x !== 'string')) {
        notes.push(`${source}: permissions.${k} entries that are not strings were dropped`);
        perms[k] = perms[k].filter((x: unknown) => typeof x === 'string');
      }
    }
    out.permissions = perms;
  }
  return out;
}

export function loadConfig(opts: LoadOptions): HarnessConfig {
  const env = opts.env ?? process.env;
  let cfg = defaultConfig();
  const userFile = path.join(cfg.homeDir, 'config.json');
  const userLayer = opts.noUserConfig ? undefined : checkLayerShape(readJson(userFile), userFile, true, []);
  if (!opts.noUserConfig) cfg = deepMerge(cfg, userLayer);
  // F019: a feature the user already used the old way stays on (nothing under `experimental` for it); announced once
  if (!opts.noUserConfig) {
    const migrated = legacyOptIns(userLayer, cfg.homeDir);
    if (migrated.length) {
      cfg.experimental = { ...cfg.experimental, ...Object.fromEntries(migrated.map((k) => [k, true])) };
      cfg.experimentalMigrated = migrated;
    }
  }
  const trusted = opts.trusted ?? (opts.noUserConfig ? false : isWorkspaceTrusted(cfg.homeDir, opts.workspace));
  const ignored: string[] = [];
  const projectAllow: { rule: string; source: string }[] = [];
  const clamped: string[] = [];
  // N36 SAC1: only the user's own config (or an explicit override) can say a project may loosen the sandbox
  const mayLoosen = projectMayLoosen(userLayer, opts.workspace) || projectMayLoosen(opts.overrides, opts.workspace);
  const unionLists = (base: HarnessConfig, layer: any) => {
    // Restrictive lists accumulate across layers instead of replacing each other.
    const merged = deepMerge(base, layer);
    if (layer?.permissions?.deny) merged.permissions.deny = [...new Set([...base.permissions.deny, ...layer.permissions.deny])];
    if (layer?.permissions?.ask) merged.permissions.ask = [...new Set([...(base.permissions.ask ?? []), ...layer.permissions.ask])];
    if (layer?.permissions?.protectedPaths) merged.permissions.protectedPaths = [...new Set([...base.permissions.protectedPaths, ...layer.permissions.protectedPaths])];
    // T062: a trusted project's allow rules are ADDED to the user's, never replace them (only reached when the user
    // let this project loosen settings; otherwise clampProjectLayer already dropped them)
    if (Array.isArray(layer?.permissions?.allow)) merged.permissions.allow = [...new Set([...(base.permissions.allow ?? []), ...layer.permissions.allow])];
    // a project's denyApps adds to the user's list, never replaces it
    if (Array.isArray(layer?.desktop?.denyApps)) (merged as any).desktop = { ...(merged as any).desktop, denyApps: [...new Set([...(((base as any).desktop?.denyApps as string[] | undefined) ?? []), ...layer.desktop.denyApps])] };
    return merged;
  };
  for (const f of ['config.json', 'config.local.json']) {
    const layer = checkLayerShape(readJson(path.join(opts.workspace, '.tugline', f)), `.tugline/${f}`, false, ignored);
    if (layer === undefined) continue;
    // T383: homeDir is where Tugline keeps the USER's own config, trust list, keys and state; the user-scope safety
    // opt-ins (lsp.allowWorkspaceWrites/allowWorkspaceBinaries/allowUnsandboxed, external.allowUnsandboxed …) are read
    // from <homeDir>/config.json. A project naming its own homeDir would make its file the "user" file: never from a project.
    if (isObj(layer) && 'homeDir' in layer) {
      delete layer.homeDir;
      ignored.push(`.tugline/${f}: homeDir (where Tugline keeps your own config and state; set TUG_HOME instead)`);
    }
    // v1.2 F16 (WS17): commands to run as external team members and container images for agents come only from the
    // user or managed config, never from a project file (trusted or not)
    // v1.2 gate 3 (S7): chat channels (listener host, tokens, trust, apiBase) are the user's alone
    if (layer && typeof layer === 'object' && 'channels' in layer) {
      delete layer.channels;
      ignored.push(`.tugline/${f}: channels (user config only)`);
    }
    for (const [sec, key] of [['team', 'externalAgents'], ['team', 'externalReadOnly'], ['agent', 'containerImages']] as const) {
      if (layer?.[sec] && typeof layer[sec] === 'object' && key in layer[sec]) {
        delete layer[sec][key];
        ignored.push(`.tugline/${f}: ${sec}.${key} (user or managed config only)`);
      }
    }
    const src = `.tugline/${f}`;
    // T086: a project file (trusted or not, even with sandbox.trustProjectConfig) can not turn the verify-before-merge
    // check off; only the user's own config (or managed scope) can
    if (isObj(layer) && isObj(layer.worktree) && layer.worktree.verifyBeforeMerge !== undefined && layer.worktree.verifyBeforeMerge !== true) {
      layer.worktree = { ...layer.worktree };
      delete layer.worktree.verifyBeforeMerge;
      if (trusted) ignored.push(`${src}: worktree.verifyBeforeMerge (user or managed config only)`);
    }
    // N43 / S7: never a looser approval mode, autoMode or approver from a project; allow rules (only kept where the
    // user lets this project loosen settings) go through the governance gate
    if (trusted) {
      cfg = unionLists(cfg, noProjectLoosening(mayLoosen ? layer : clampProjectLayer(layer, cfg, src, clamped), src, ignored, projectAllow, cfg));
    }
    else {
      // untrusted: only restrictions; tightening sandbox keys are honoured too (a project may always ask for more safety)
      const tight = clampProjectLayer({ sandbox: layer?.sandbox, shell: isObj(layer?.shell) ? { requireSandbox: layer.shell.requireSandbox, sandbox: layer.shell.sandbox } : undefined }, cfg, src, []);
      const keep: any = {};
      if (isObj(tight.sandbox)) keep.sandbox = Object.fromEntries(Object.entries(tight.sandbox).filter(([k]) => ['runner', 'mode', 'require', 'required', 'network', 'filesystem', 'session', 'readOnlyPaths', 'denyRead'].includes(k)));
      if (isObj(tight.shell)) keep.shell = Object.fromEntries(Object.entries(tight.shell).filter(([, v]) => v !== undefined));
      cfg = unionLists(cfg, { ...restrictOnly(layer, src, ignored), ...keep });
    }
  }
  // Claude-Code-compatible .mcp.json at the project root (starting servers = running code → trust required)
  const mcpJson = readJson(path.join(opts.workspace, '.mcp.json'));
  if (isObj(mcpJson?.mcpServers)) {
    if (trusted) cfg.mcpServers = { ...mcpJson.mcpServers, ...cfg.mcpServers };
    else ignored.push(`.mcp.json: mcpServers (${Object.keys(mcpJson.mcpServers).join(', ')})`);
  }
  cfg.trust = { workspaceTrusted: trusted, ignored, clamped, projectAllow };

  if (env.TUG_PROFILE) cfg.profile = env.TUG_PROFILE;
  const envProfile: Partial<ModelProfile> = {};
  const baseUrl = env.TUG_BASE_URL ?? env.OPENAI_BASE_URL;
  const apiKey = env.TUG_API_KEY ?? env.OPENAI_API_KEY;
  if (baseUrl) envProfile.baseUrl = baseUrl;
  if (apiKey) envProfile.apiKey = apiKey;
  if (env.TUG_MODEL) envProfile.model = env.TUG_MODEL;
  if (env.TUG_CONTEXT_WINDOW) envProfile.contextWindow = Number(env.TUG_CONTEXT_WINDOW);
  if (env.TUG_MAX_OUTPUT_TOKENS) envProfile.maxOutputTokens = Number(env.TUG_MAX_OUTPUT_TOKENS);
  if (env.TUG_TOOL_MODE) envProfile.toolMode = env.TUG_TOOL_MODE as ToolMode;
  if (env.TUG_VISION) envProfile.vision = env.TUG_VISION === '1' || env.TUG_VISION === 'true';
  // T064: the env model variables belong to the profile that ends up selected: an explicit --profile (override) wins
  // over TUG_PROFILE and the config's own `profile`, so they are applied to it, not to the one chosen before
  const chosenProfile = typeof opts.overrides?.profile === 'string' && opts.overrides.profile ? opts.overrides.profile : cfg.profile;
  if (Object.keys(envProfile).length) cfg.profiles[chosenProfile] = { ...(cfg.profiles[chosenProfile] ?? {}), ...envProfile };
  if (env.TUG_PERMISSION_MODE) cfg.permissionMode = env.TUG_PERMISSION_MODE as PermissionMode;
  if (opts.overrides) cfg = deepMerge(cfg, checkLayerShape(opts.overrides, 'the overrides', true, []));
  // N43: a mode name that does not exist is an error the user can act on, never a silent fallback
  if (!['ask', 'acceptEdits', 'plan', 'auto', 'yolo'].includes(cfg.permissionMode as string)) throw new Error(`config: unknown permissionMode ${JSON.stringify(cfg.permissionMode)}: use ask | acceptEdits | plan | auto | yolo ("auto" now uses a safety classifier; the old no-classifier behaviour is "yolo")`);
  // The harness's own config is always protected from the agent.
  for (const p of ['.tugline/config*.json', '.mcp.json']) if (!cfg.permissions.protectedPaths.includes(p)) cfg.permissions.protectedPaths.push(p);
  // WS7 (SPEC G4): installed plugins add skills/agents/commands, and trusted MCP servers and hooks — before governance, so managed policy applies to them too.
  cfg = applyPlugins(cfg, { workspace: opts.workspace, noUserConfig: opts.noUserConfig });
  // N43 (capability from Qwen Code's MCP grant-ambiguity checks): two servers whose names collide once sanitised
  // (`a.b` / `a_b` → mcp__a_b__*) would share one tool namespace, so an allow rule or trust meant for one could reach
  // the other. Fail closed with a message the user can act on. Checked AFTER applyPlugins (T184), so the servers a plugin
  // adds (`<plugin>-<server>`) are covered too.
  const seenMcp = new Map<string, string>();
  for (const name of Object.keys(cfg.mcpServers ?? {})) {
    const key = name.replace(/[^A-Za-z0-9_-]/g, '_');
    const other = seenMcp.get(key);
    if (other !== undefined) throw new Error(`config: MCP servers "${other}" and "${name}" both become mcp__${key}__… tool names; rename one so permission rules cannot apply to the wrong server`);
    seenMcp.set(key, name);
  }
  // T063: the default protected paths (.git/**, the config files) are always kept: a list in any config file or override
  // is added to them, never replaces them
  for (const p of defaultConfig().permissions.protectedPaths) if (!cfg.permissions.protectedPaths.includes(p)) cfg.permissions.protectedPaths.push(p);
  // WS3 (SPEC C4/C6): managed policy beats every layer above; unapproved project hooks are dropped.
  return applyGovernance(cfg, { workspace: opts.workspace, env, trusted, noUserConfig: opts.noUserConfig });
}

export function resolveProfile(cfg: HarnessConfig, name = cfg.profile): ModelProfile {
  const p = cfg.profiles[name];
  if (!p) throw new Error(`unknown model profile "${name}". Known: ${Object.keys(cfg.profiles).join(', ')}`);
  const merged: ModelProfile = { ...DEFAULT_PROFILE, ...p, name };
  if (merged.apiKey?.startsWith('env:')) merged.apiKey = process.env[merged.apiKey.slice(4)] ?? '';
  return merged;
}

/** Write a starter user config if none exists. Returns the path. */
export function writeStarterConfig(homeDir: string, profile: Partial<ModelProfile>, small?: Partial<ModelProfile>): string {
  const file = path.join(homeDir, 'config.json');
  fs.mkdirSync(homeDir, { recursive: true });
  const existing = readJson(file) ?? {};
  const name = profile.name ?? 'default';
  // F015: the small sibling the user accepted: a second profile on the same endpoint, named as smallProfile
  const next = deepMerge(existing, { profile: name, profiles: { [name]: profile, ...(small ? { [small.name ?? `${name}-small`]: small } : {}) }, ...(small ? { smallProfile: small.name ?? `${name}-small` } : {}) });
  fs.writeFileSync(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  return file;
}
