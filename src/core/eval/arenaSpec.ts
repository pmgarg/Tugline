/**
 * v1.8 F028 (N47): arena contestant specs. A contestant is one of
 *
 *   { "kind": "model",    "model": "<profile or model id>", "name"?: "…" }
 *       our agent, the arena's config, on that model (what `--models` gives)
 *   { "kind": "agent",    "name"?: "…", "profile"?: "<existing profile>" | "model"?: "<model id>",
 *     "config"?: { "agent": {…}, "skills": { "dirs": […], "disabled": […] }, "routing": {…}, "smallProfile": "…",
 *                  "permissionMode": "…" } }
 *       a whole Tugline agent: a profile and a behaviour/skill set of its own
 *   { "kind": "external", "preset": "cline" | "aider" | …, "name"?: "…", "pin"?: "3.0.74" }
 *       another agent's CLI through the external-agent gate and the OS sandbox (what `--agents` gives)
 *
 * Specs are validated strictly: an unknown key is refused, and so is every key that would loosen what the arena
 * enforces for all contestants alike. An agent arm may change how the agent behaves, never what it may do:
 *   - no permissions, protected paths, shell or sandbox settings, hooks, MCP servers or new model profiles (endpoints,
 *     keys); `routing.approver` (the auto-mode classifier) is a permission decision and is refused too;
 *   - its permissionMode may be the arena's or stricter (plan < ask < acceptEdits < auto < yolo), never looser;
 *   - budgets and limits (maxTurns, maxTokens, maxCostUsd, tool-call and wall-time limits, the thrash ceiling) are the
 *     arena's (--budget-tokens, --budget-usd, --max-turns), the same for every contestant;
 *   - the check is the arena's (agent.verifyCommands is refused), the reviewer may only get stricter, skills may only
 *     be added or disabled (a managed allowSkills list still applies to the added ones), and a model id must not be
 *     one a managed lockedProfile forbids.
 * An external arm runs a preset only: custom commands, environment or timeouts are refused (the arena's timeout
 * applies), and the gate decides the sandbox (`external.allowUnsandboxed` at user scope only).
 */
import fs from 'node:fs';
import path from 'node:path';
import { isPermissionMode } from '../approver/modes.js';
import type { HarnessConfig } from '../config.js';
import type { PermissionMode } from '../types.js';
import { EXTERNAL_PRESETS } from './external.js';

export class ArenaSpecError extends Error {}

export interface AgentArmConfig {
  agent?: Record<string, unknown>;
  skills?: { dirs?: string[]; disabled?: string[] };
  routing?: Record<string, string>;
  smallProfile?: string;
  permissionMode?: PermissionMode;
}

export type ContestantSpec =
  | { kind: 'model'; name: string; model: string }
  | { kind: 'agent'; name: string; profile?: string; model?: string; config: AgentArmConfig }
  | { kind: 'external'; name: string; preset: string; pin?: string };

export interface SpecContext {
  config: HarnessConfig;
  /** the arena's permission mode (an arm may only be as strict or stricter) */
  mode: PermissionMode;
  /** the user's workspace: relative skill dirs resolve against it */
  workspace: string;
}

/** Looseness of a permission mode: a higher rank approves more without a human. */
export const MODE_RANK: Record<PermissionMode, number> = { plan: 0, ask: 1, acceptEdits: 2, auto: 3, yolo: 4 };
const REVIEW_RANK: Record<string, number> = { off: 0, auto: 1, always: 2 };
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:@/+-]{0,59}$/;
const PIN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Why a top-level config key is not an arm setting (the generic message covers the rest). */
const REFUSED_TOP: Record<string, string> = {
  permissions: 'permissions (allow/deny/ask rules, protected paths, extra directories) are the arena\'s, the same for every contestant',
  shell: 'shell and OS sandbox settings are the arena\'s, the same for every contestant',
  sandbox: 'the OS sandbox is the arena\'s, the same for every contestant',
  hooks: 'hooks run commands outside the permission engine; an arm may not add them',
  mcpServers: 'an arm may not add MCP servers (contestants run without MCP)',
  profiles: 'an arm may not define model profiles (endpoints, keys); name an existing one with "profile"',
  approver: 'the approval classifier is a permission decision, the arena\'s for every contestant',
  external: 'the external-agent gate is user scope only',
  managed: 'the managed policy cannot be set here',
  experimental: 'experimental features are user or managed scope',
  homeDir: 'not an arm setting',
  limits: 'usage limits are the arena\'s, the same for every contestant',
  usage: 'usage limits are the arena\'s, the same for every contestant',
  audit: 'the audit sink is user or managed scope',
  web: 'network settings are the arena\'s, the same for every contestant',
};

const BUDGET_KEYS = ['maxTurns', 'maxTokens', 'maxCostUsd', 'maxToolCalls', 'maxWallTimeMs', 'subagentMaxTokens', 'subagentMaxCostUsd', 'maxRepeatFailures', 'maxSubagentDepth', 'maxDepth'];
const SAFETY_KEYS = ['taint', 'taintShellNetwork', 'taintJobs', 'unsavedBuffers', 'backgroundJobs', 'containerImages', 'autoMemory'];
const CHECK_KEYS = ['verifyCommands', 'checkTimeoutMs'];

type Check = (v: unknown) => string | undefined;
const bool: Check = (v) => (typeof v === 'boolean' ? undefined : 'must be true or false');
const oneOf = (...xs: string[]): Check => (v) => (typeof v === 'string' && xs.includes(v) ? undefined : `must be one of ${xs.join(', ')}`);
const int = (lo: number, hi: number): Check => (v) => (typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi ? undefined : `must be a whole number from ${lo} to ${hi}`);
const num = (lo: number, hi: number): Check => (v) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? undefined : `must be a number from ${lo} to ${hi}`);
const names = (max: number): Check => (v) => (Array.isArray(v) && v.length <= max && v.every((x) => typeof x === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(x)) ? undefined : `must be a list of at most ${max} names`);

/** agent.* keys an arm may set: how the agent works, not what it may do or spend. */
export const AGENT_ARM_KEYS: Record<string, Check> = {
  promptStyle: oneOf('full', 'compact'),
  autoValidate: bool,
  requireVerification: bool,
  parallelReadOnlyTools: bool,
  compactAt: num(0.3, 0.95),
  maxToolOutputChars: int(1000, 200_000),
  prereqStop: bool,
  blockedAfterTurns: int(1, 50),
  maxParallelSubagents: int(1, 8),
  toolSearch: oneOf('auto', 'on', 'off'),
  toolSearchThreshold: int(1, 1000),
  deferMcpTools: bool,
  coreTools: names(50),
  modelOverlays: bool,
  repoMapTokens: int(0, 20_000),
  repoMapMaxFiles: int(0, 1_000_000),
  repoMapWaitMs: int(0, 60_000),
  backgroundCompaction: bool,
  harnessCheck: oneOf('auto', 'off'),
  review: oneOf('off', 'auto', 'always'),
  reviewRounds: int(1, 5),
};

/** routing roles an arm may point at another existing profile (approver is a permission decision: refused). */
export const ROUTING_ARM_KEYS = ['planner', 'editor', 'summarizer', 'explore', 'reviewer', 'commit', 'docs', 'extract', 'verifier'];

/** The managed lockedProfile's model, when it locks one and `model` is a different one. */
export function lockedModelRefusal(cfg: HarnessConfig, model: string): string | undefined {
  const locked = cfg.managed?.policy?.lockedProfile?.model;
  if (locked === undefined || locked === model) return undefined;
  return `model "${model}" is not allowed: your organisation's managed policy locks the model to "${locked}" (lockedProfile)`;
}

function refuse(where: string, msg: string): never {
  throw new ArenaSpecError(`${where}: ${msg}`);
}

function onlyKeys(where: string, o: Record<string, unknown>, allowed: string[], why: (k: string) => string | undefined = () => undefined): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) refuse(`${where}.${k}`, why(k) ?? `unknown key (allowed: ${allowed.join(', ')})`);
}

function nameOf(where: string, raw: unknown, fallback: string): string {
  if (raw === undefined) return fallback.slice(0, 60);
  if (typeof raw !== 'string' || !NAME.test(raw)) refuse(`${where}.name`, 'must be 1-60 characters: letters, digits and . _ : @ / + - (starting with a letter or digit)');
  return raw;
}

function modelId(where: string, raw: unknown, ctx: SpecContext): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 200 || /[\u0000-\u001f\u007f]/.test(raw)) refuse(where, 'must be a profile name or a model id (1-200 printable characters)');
  if (!ctx.config.profiles[raw]) {
    const why = lockedModelRefusal(ctx.config, raw);
    if (why) refuse(where, why);
  }
  return raw;
}

function profileName(where: string, raw: unknown, ctx: SpecContext): string {
  if (typeof raw !== 'string' || !ctx.config.profiles[raw]) refuse(where, `must name an existing model profile (known: ${Object.keys(ctx.config.profiles).join(', ')})`);
  return raw;
}

function agentConfig(where: string, raw: unknown, ctx: SpecContext): AgentArmConfig {
  if (raw === undefined) return {};
  if (!isObj(raw)) refuse(where, 'must be an object');
  onlyKeys(where, raw, ['agent', 'skills', 'routing', 'smallProfile', 'permissionMode'], (k) => (REFUSED_TOP[k] ? `refused: ${REFUSED_TOP[k]}` : undefined));
  const out: AgentArmConfig = {};
  if (raw.agent !== undefined) {
    if (!isObj(raw.agent)) refuse(`${where}.agent`, 'must be an object');
    const ag: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw.agent)) {
      const w = `${where}.agent.${k}`;
      if (BUDGET_KEYS.includes(k)) refuse(w, 'refused: budgets and limits are the arena\'s (--budget-tokens, --budget-usd, --max-turns), the same for every contestant');
      if (SAFETY_KEYS.includes(k)) refuse(w, 'refused: a safety setting is the arena\'s, the same for every contestant');
      if (CHECK_KEYS.includes(k)) refuse(w, 'refused: the check is the arena\'s (--check), the same for every contestant');
      const check = AGENT_ARM_KEYS[k];
      if (!check) refuse(w, `unknown key (allowed: ${Object.keys(AGENT_ARM_KEYS).join(', ')})`);
      const bad = check(v);
      if (bad) refuse(w, bad);
      if (k === 'review') {
        const cur = (ctx.config.agent as { review?: string }).review ?? 'auto';
        if (REVIEW_RANK[v as string]! < (REVIEW_RANK[cur] ?? REVIEW_RANK.auto)) refuse(w, `refused: the reviewer may only be made stricter than the arena's ("${cur}"; off < auto < always)`);
      }
      ag[k] = v;
    }
    out.agent = ag;
  }
  if (raw.skills !== undefined) {
    if (!isObj(raw.skills)) refuse(`${where}.skills`, 'must be an object');
    onlyKeys(`${where}.skills`, raw.skills, ['dirs', 'disabled']);
    const s: AgentArmConfig['skills'] = {};
    if (raw.skills.dirs !== undefined) {
      const d = raw.skills.dirs;
      if (!Array.isArray(d) || d.length > 20 || !d.every((x) => typeof x === 'string' && x.trim() && !x.includes('\u0000'))) refuse(`${where}.skills.dirs`, 'must be a list of at most 20 directory paths');
      s.dirs = (d as string[]).map((x) => {
        const abs = path.resolve(ctx.workspace, x);
        let ok = false;
        try {
          ok = fs.statSync(abs).isDirectory();
        } catch {
          /* missing */
        }
        if (!ok) refuse(`${where}.skills.dirs`, `${JSON.stringify(x)} is not a directory`);
        return abs;
      });
    }
    if (raw.skills.disabled !== undefined) {
      const bad = names(200)(raw.skills.disabled);
      if (bad) refuse(`${where}.skills.disabled`, bad);
      s.disabled = [...(raw.skills.disabled as string[])];
    }
    out.skills = s;
  }
  if (raw.routing !== undefined) {
    if (!isObj(raw.routing)) refuse(`${where}.routing`, 'must be an object');
    onlyKeys(`${where}.routing`, raw.routing, ROUTING_ARM_KEYS, (k) => (k === 'approver' ? 'refused: the approval classifier is a permission decision, the arena\'s for every contestant' : undefined));
    out.routing = Object.fromEntries(Object.entries(raw.routing).map(([k, v]) => [k, profileName(`${where}.routing.${k}`, v, ctx)]));
  }
  if (raw.smallProfile !== undefined) out.smallProfile = profileName(`${where}.smallProfile`, raw.smallProfile, ctx);
  if (raw.permissionMode !== undefined) {
    const m = raw.permissionMode;
    if (!isPermissionMode(m)) refuse(`${where}.permissionMode`, `must be one of ${Object.keys(MODE_RANK).join(', ')}`);
    if (MODE_RANK[m] > MODE_RANK[ctx.mode]) refuse(`${where}.permissionMode`, `refused: "${m}" is looser than the arena's mode "${ctx.mode}" (an arm may be as strict or stricter: plan < ask < acceptEdits < auto < yolo)`);
    out.permissionMode = m;
  }
  return out;
}

/** Validate one contestant spec (index for messages). Throws ArenaSpecError naming the key and the reason. */
export function validateContestant(raw: unknown, i: number, ctx: SpecContext): ContestantSpec {
  const where = `contestant ${i + 1}`;
  if (!isObj(raw)) refuse(where, 'must be an object with "kind": "model" | "agent" | "external"');
  const kind = raw.kind;
  if (kind === 'model') {
    onlyKeys(where, raw, ['kind', 'model', 'name']);
    const model = modelId(`${where}.model`, raw.model, ctx);
    return { kind, model, name: nameOf(where, raw.name, model) };
  }
  if (kind === 'agent') {
    onlyKeys(where, raw, ['kind', 'name', 'profile', 'model', 'config'], (k) => (REFUSED_TOP[k] || k === 'permissionMode' || k === 'agent' || k === 'skills' || k === 'routing' ? `put arm settings under "config"${REFUSED_TOP[k] ? ` (and this one is refused: ${REFUSED_TOP[k]})` : ''}` : undefined));
    if (raw.profile !== undefined && raw.model !== undefined) refuse(where, 'give "profile" or "model", not both');
    const profile = raw.profile !== undefined ? profileName(`${where}.profile`, raw.profile, ctx) : undefined;
    const model = raw.model !== undefined ? modelId(`${where}.model`, raw.model, ctx) : undefined;
    const config = agentConfig(`${where}.config`, raw.config, ctx);
    return { kind, name: nameOf(where, raw.name, `tugline:${profile ?? model ?? ctx.config.profile}`), ...(profile ? { profile } : {}), ...(model ? { model } : {}), config };
  }
  if (kind === 'external') {
    onlyKeys(where, raw, ['kind', 'preset', 'name', 'pin'], (k) =>
      ['command', 'setup', 'version', 'env', 'model', 'timeout_s'].includes(k)
        ? 'refused: an arena external arm runs a preset only (no custom commands, environment, model names or timeouts; the arena\'s timeout applies)'
        : ['allowUnsandboxed', 'sandbox', 'unsandboxed'].includes(k)
          ? 'refused: the external-agent gate decides the sandbox (only "external": {"allowUnsandboxed": true} in ~/.tugline/config.json runs one without it)'
          : undefined,
    );
    if (typeof raw.preset !== 'string' || !EXTERNAL_PRESETS[raw.preset]) refuse(`${where}.preset`, `must be one of ${Object.keys(EXTERNAL_PRESETS).join(', ')}`);
    const preset = raw.preset as string;
    let pin: string | undefined;
    if (raw.pin !== undefined) {
      const p = EXTERNAL_PRESETS[preset]!;
      if (![p.command, p.setup, p.version].some((c) => c?.includes('{{pin}}'))) refuse(`${where}.pin`, `preset "${preset}" has no pinned version to set`);
      if (typeof raw.pin !== 'string' || !PIN.test(raw.pin)) refuse(`${where}.pin`, 'must be a version (letters, digits, . + -)');
      pin = raw.pin;
    }
    return { kind, preset, name: nameOf(where, raw.name, preset), ...(pin ? { pin } : {}) };
  }
  refuse(`${where}.kind`, `must be "model", "agent" or "external" (got ${JSON.stringify(kind)})`);
}

/** Validate a list of specs (an array, or `{ "contestants": [...] }`). Names must be unique. */
export function parseContestants(raw: unknown, ctx: SpecContext): ContestantSpec[] {
  const list = isObj(raw) && Array.isArray(raw.contestants) && Object.keys(raw).length === 1 ? raw.contestants : raw;
  if (!Array.isArray(list)) throw new ArenaSpecError('contestants: expected a JSON array of contestant specs (or {"contestants": [...]})');
  const out = list.map((x, i) => validateContestant(x, i, ctx));
  const seen = new Set<string>();
  for (const c of out) {
    if (seen.has(c.name)) throw new ArenaSpecError(`contestant "${c.name}" is listed twice (give each one its own "name")`);
    seen.add(c.name);
  }
  return out;
}

/** `--contestants <file.json>` or inline JSON (starting with `[` or `{`). */
export function readContestants(arg: string, ctx: SpecContext): ContestantSpec[] {
  const t = arg.trim();
  let text = t;
  if (!t.startsWith('[') && !t.startsWith('{')) {
    const file = path.resolve(ctx.workspace, t);
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (e) {
      throw new ArenaSpecError(`contestants: cannot read ${file}: ${(e as Error).message}`);
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ArenaSpecError(`contestants: not valid JSON: ${(e as Error).message}`);
  }
  return parseContestants(parsed, ctx);
}
