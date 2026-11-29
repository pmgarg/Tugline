/**
 * WS4 settings: defaults for the v1.0 `agent.*` additions and the `routing`
 * section (SPEC S0.4, D10). config.ts only declares the optional fields; the
 * defaults live here so the shared config file stays untouched.
 */
import type { HarnessConfig } from '../config.js';

/** D10: model routing ladder. Each value is a profile name from `profiles`. */
export interface RoutingConfig {
  /** main loop while in plan mode */
  planner?: string;
  /** edit/apply helper calls (A8 apply model may use it) */
  editor?: string;
  /** compaction and "summarise up to here" */
  summarizer?: string;
  /** explore subagents */
  explore?: string;
  /** classifier approver (C3) */
  approver?: string;
  /** v1.8 F010: the independent reviewer before the final answer (agent.review); default: the main profile */
  reviewer?: string;
  /** F014: commit-message generation (VS Code); falls back to smallProfile */
  commit?: string;
  /** F014: docs/wiki/changelog summaries and `ask`; falls back to docs.profile, routing.explore, then smallProfile */
  docs?: string;
  /** F014: web_fetch page extraction; falls back to smallProfile */
  extract?: string;
  /** F014/F029: the independent goal verifier; goal.verifierModel wins over it when that names a configured profile, then this, then the main model (never silently a small one) */
  verifier?: string;
}

export type RoutingRole = keyof RoutingConfig | 'main';

/**
 * F014: every auxiliary model call has a role; this table is the one place that says which profile serves it.
 * `chain` is tried in order (config paths, then `profile`/`smallProfile`); the first that names a profile that exists wins.
 * The agent's `llmFor`, `tug doctor` and the VS Code status all read it, so they cannot disagree.
 */
export interface RoleSpec {
  role: string;
  what: string;
  chain: string[];
  /** true when the role falls back to smallProfile (a cheap model is fine); false when the main model is the safe default */
  small: boolean;
}
export const ROLE_TABLE: RoleSpec[] = [
  { role: 'main', what: 'the agent loop', chain: ['profile'], small: false },
  { role: 'planner', what: 'the loop in plan mode', chain: ['routing.planner', 'profile'], small: false },
  { role: 'editor', what: 'apply-edit model', chain: ['edit.applyModel', 'routing.editor', 'profile'], small: false },
  { role: 'summarizer', what: 'compaction and auto-memory summaries', chain: ['routing.summarizer', 'smallProfile', 'profile'], small: true },
  { role: 'explore', what: 'explore subagents', chain: ['routing.explore', 'smallProfile', 'profile'], small: true },
  { role: 'approver', what: 'approval classifier (auto mode and approver)', chain: ['autoMode.profile', 'approver.profile', 'routing.approver', 'smallProfile', 'profile'], small: true },
  { role: 'commit', what: 'commit messages (VS Code)', chain: ['routing.commit', 'smallProfile', 'profile'], small: true },
  { role: 'docs', what: 'wiki, docs, changelog and ask summaries', chain: ['docs.profile', 'routing.docs', 'routing.explore', 'smallProfile', 'profile'], small: true },
  { role: 'extract', what: 'web_fetch page extraction', chain: ['routing.extract', 'smallProfile', 'profile'], small: true },
  { role: 'verifier', what: 'independent goal verifier', chain: ['goal.verifierModel', 'routing.verifier', 'profile'], small: false },
  { role: 'reviewer', what: 'review before the final answer (agent.review)', chain: ['routing.reviewer', 'profile'], small: false },
];
/** Roles whose client falls back to smallProfile when no `routing.<role>` is set. */
export const SMALL_ROLES: ReadonlySet<string> = new Set(ROLE_TABLE.filter((r) => r.small).map((r) => r.role));

const lookup = (cfg: unknown, dotted: string): unknown => dotted.split('.').reduce<any>((o, k) => (o && typeof o === 'object' ? o[k] : undefined), cfg);

/**
 * F014: the profile that serves a role, and the setting that chose it. This is the ONLY resolver: the agent's `llmFor`,
 * both approval classifiers (auto mode and the C3 approver), the goal verifier, docs, commit messages, `tug doctor` and
 * the VS Code status all call it, so what is reported is what runs. A chain entry that names no configured profile is
 * skipped (and listed in `ignored`; `roleWarnings` reports it), never used as a name.
 */
export function roleProfile(cfg: HarnessConfig, role: string): { role: string; profile: string; source: string; ignored: string[] } {
  const spec = ROLE_TABLE.find((r) => r.role === role);
  const ignored: string[] = [];
  let hit: { profile: string; source: string } | undefined;
  for (const src of spec?.chain ?? ['profile']) {
    const v = lookup(cfg, src);
    if (typeof v !== 'string' || !v) continue;
    if (!cfg.profiles?.[v]) {
      if (src !== 'profile') ignored.push(`${src} "${v}"`);
      continue;
    }
    hit ??= { profile: v, source: src === 'profile' ? 'main profile' : src };
  }
  return { role, ...(hit ?? { profile: cfg.profile, source: 'main profile' }), ignored };
}
/**
 * F014: which client serves a role, from roleProfile: the shared small client (the role resolved to smallProfile),
 * the caller's main client (no setting routed it), or a client of its own for the profile a setting named.
 */
export function roleClientKind(cfg: HarnessConfig, role: string): { profile: string; source: string; kind: 'small' | 'main' | 'own' } {
  const { profile, source } = roleProfile(cfg, role);
  const small = cfg.smallProfile && cfg.profiles?.[cfg.smallProfile] ? cfg.smallProfile : undefined;
  // "main": nothing routed the role, so it runs on the caller's own model (a subagent's profile, for a subagent)
  return { profile, source, kind: small && profile === small ? 'small' : source === 'main profile' ? 'main' : 'own' };
}
/** F014: every role with its profile (doctor, VS Code status). */
export function roleReport(cfg: HarnessConfig): { role: string; what: string; profile: string; model: string; source: string }[] {
  return ROLE_TABLE.map((r) => {
    const p = roleProfile(cfg, r.role);
    return { role: r.role, what: r.what, profile: p.profile, model: cfg.profiles?.[p.profile]?.model ?? '', source: p.source };
  });
}
/**
 * F014: one warning per role setting that names a profile that does not exist (a typo, a removed profile), saying what
 * serves the roles that read it instead. Printed by `tug doctor`, the VS Code status and logged when an agent starts.
 */
export function roleWarnings(cfg: HarnessConfig): string[] {
  const bySetting = new Map<string, string[]>();
  for (const r of ROLE_TABLE) {
    const p = roleProfile(cfg, r.role);
    for (const s of p.ignored) bySetting.set(s, [...(bySetting.get(s) ?? []), `${r.role}: ${p.profile} via ${p.source}`]);
  }
  return [...bySetting].map(([s, uses]) => `${s} names no configured profile and is ignored (${uses.join('; ')})`);
}

declare module '../config.js' {
  interface HarnessConfigExtensions {
    /** v1.1 R6: anchor each journal record's hash outside the workspace (http(s) URL or absolute file path). */
    audit?: { sink?: string };
    routing?: RoutingConfig;
  }
  interface AgentConfigExtensions {
    /** D1: concurrent `task` calls per turn (default 3) */
    maxParallelSubagents?: number;
    /** D3: 'auto' defers schemas when there are many tools; 'on' always; 'off' never (default auto) */
    toolSearch?: 'auto' | 'on' | 'off';
    /** D3: tool count above which only core tools + tool_search are sent (default 20) */
    toolSearchThreshold?: number;
    /** D3: while tool search is active, MCP tools are always deferred (never core). Default true. */
    deferMcpTools?: boolean;
    /** D3: extra tool names always sent in full when tool search is active */
    coreTools?: string[];
    /** D4: per-model prompt notes and request defaults (default true) */
    modelOverlays?: boolean;
    /** D5: bash run_in_background + job tools. Off by default (R2). */
    backgroundJobs?: boolean;
    /** D6: propose memories at session end (asks the user). Off by default. */
    autoMemory?: boolean;
    /** D7: repo-map token budget in the first-turn context; 0 = off (default 1500) */
    repoMapTokens?: number;
    /** D7: globs never mapped (default: eval task trees). .tuglineignore and secret files are always excluded. */
    repoMapExclude?: string[];
    /** R15: max source files the repo map scans; 0 = no limit (default). Was a fixed 3000. */
    repoMapMaxFiles?: number;
    /** R15: persist per-file extraction under <homeDir>/index/<project>/ so later sessions reparse only changed files (default true) */
    repoMapCache?: boolean;
    /**
     * F012: how long the first model request may wait for the repo map. Default 0: it never waits; the map is built in
     * the background and used when it is already ready, else attached at the next turn boundary as a context message.
     * A positive value is an explicit opt-in to waiting (up to that many ms) so the very first request carries the map.
     */
    repoMapWaitMs?: number;
    /** D8: pre-build the compaction summary in the background at 60% of the budget (default true) */
    backgroundCompaction?: boolean;
    /** G2: after untrusted content is read, outbound actions (exfiltration, publishing, persistence, outside writes) need a human. Default 'ask'. */
    taint?: 'ask' | 'off';
    /** G2: while tainted, shell commands run sandboxed with network 'none' (default) or only package 'registries' (N30 proxy preset). */
    taintShellNetwork?: 'none' | 'registries';
    /** G2: background jobs that started before the run was tainted: 'stop' them (default) or 'keep' them (warned). */
    taintJobs?: 'stop' | 'keep';
    /** v1.1 R8: documents the user had unsaved changes in, before a shell command: 'ask' (default), 'save' first, or run against the 'disk' version. */
    unsavedBuffers?: 'ask' | 'save' | 'disk';
    /** v1.1 R2: the project's check, run by the harness itself to verify the work (the documented way to get `verified` reliably) */
    verifyCommands?: string[];
    /** v1.1 R2 batch 4: the harness runs the check fixed at run start when the model claims success and at the end of the run ('auto', default) or never ('off': runs end unverified) */
    harnessCheck?: 'auto' | 'off';
    /** v1.1 R2 batch 4: timeout for each harness check command (default 600000 ms) */
    checkTimeoutMs?: number;
  }
}

export interface CoreSettings {
  maxParallelSubagents: number;
  toolSearch: 'auto' | 'on' | 'off';
  toolSearchThreshold: number;
  deferMcpTools: boolean;
  coreTools: string[];
  modelOverlays: boolean;
  backgroundJobs: boolean;
  autoMemory: boolean;
  repoMapTokens: number;
  repoMapExclude: string[];
  repoMapMaxFiles: number;
  repoMapCache: boolean;
  repoMapWaitMs: number;
  backgroundCompaction: boolean;
  taint: 'ask' | 'off';
  taintShellNetwork: 'none' | 'registries';
  unsavedBuffers: 'ask' | 'save' | 'disk';
  taintJobs: 'stop' | 'keep';
  verifyCommands: string[];
  harnessCheck: 'auto' | 'off';
  checkTimeoutMs: number;
}

export const DEFAULT_CORE_SETTINGS: CoreSettings = {
  maxParallelSubagents: 3,
  toolSearch: 'auto',
  toolSearchThreshold: 20,
  deferMcpTools: true,
  coreTools: [],
  modelOverlays: true,
  backgroundJobs: false,
  autoMemory: false,
  repoMapTokens: 1800, // T075: ~5.7k chars at 3.2 chars/token, about what 1500 tokens held at the old 3.6 estimate
  repoMapExclude: ['**/evals/**/tasks/**'],
  repoMapMaxFiles: 0,
  repoMapCache: true,
  repoMapWaitMs: 0, // F012: never wait; opt in to waiting with a positive value
  backgroundCompaction: true,
  taint: 'ask',
  taintShellNetwork: 'none',
  unsavedBuffers: 'ask',
  taintJobs: 'stop',
  verifyCommands: [],
  harnessCheck: 'auto',
  checkTimeoutMs: 600_000,
};

export function coreSettings(cfg: HarnessConfig): CoreSettings {
  const a = (cfg.agent ?? {}) as Partial<CoreSettings>;
  const out = { ...DEFAULT_CORE_SETTINGS };
  for (const k of Object.keys(out) as (keyof CoreSettings)[]) if (a[k] !== undefined && a[k] !== null) (out as any)[k] = a[k];
  out.maxParallelSubagents = Math.max(1, Math.floor(Number(out.maxParallelSubagents) || 1));
  out.repoMapTokens = Math.max(0, Math.floor(Number(out.repoMapTokens) || 0));
  // T060: a value that is not a number ("soon", NaN) falls back to the default (the old `?? 3000` kept it as NaN)
  const wait = Number(out.repoMapWaitMs);
  out.repoMapWaitMs = Number.isFinite(wait) ? Math.max(0, Math.floor(wait)) : DEFAULT_CORE_SETTINGS.repoMapWaitMs;
  out.checkTimeoutMs = Math.max(1000, Math.min(Math.floor(Number(out.checkTimeoutMs) || 600_000), 3_600_000));
  if (out.harnessCheck !== 'off') out.harnessCheck = 'auto';
  return out;
}
