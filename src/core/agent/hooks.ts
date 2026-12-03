/**
 * Hooks: deterministic shell commands run at lifecycle points (Claude-Code style).
 *
 * The command receives a JSON payload on stdin (`hook_event_name`, `cwd`, event
 * fields). Exit code 0 = continue; stdout may be JSON:
 *   {"decision":"block","reason":"…"}                      (v0.1 contract)
 *   {"hookSpecificOutput":{"permissionDecision":"deny|allow|ask","permissionDecisionReason":"…"}}
 *   {"hookSpecificOutput":{"decision":{"behavior":"allow|deny"}}}  (PermissionRequest)
 *   {"additionalContext":"…"} / {"hookSpecificOutput":{"additionalContext":"…"}}
 * Exit code 2 = block, and stderr is fed back to the model as the reason. Any
 * other exit code, a crash or a timeout is a hook error: it is journaled (`hook_error`) and, for a PreToolUse guard
 * hook, FAILS CLOSED (the call is blocked with a message naming the hook); other events carry on without it.
 *
 * The payload carries both Tugline's names (`tool`, `args`) and Claude Code's (`tool_name`, `tool_input`,
 * `tool_response`, `hook_event_name`), so a hook copied from Claude Code works unchanged.
 *
 * Events (SPEC C6): PreToolUse, PostToolUse, UserPromptSubmit, Stop (run by the
 * agent loop) and SessionStart, SessionEnd, PreCompact, SubagentStart,
 * SubagentStop, PermissionRequest, Notification (run by the extension below).
 *
 * Hook trust (SPEC C6): a hook defined by the *project* (.tugline/config*.json)
 * runs only if the workspace is trusted AND the hash of that hook (event,
 * matcher, command) was approved by the user. Approvals live next to the
 * workspace trust file (~/.tugline/trusted-hooks.json); editing a hook
 * changes its hash, so a modified hook needs approval again. Unapproved project
 * hooks are removed from the config at load time (gateProjectHooks, called once
 * from loadConfig), so no code path can run them.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessConfig, HookConfig } from '../config.js';
import { scrubbedEnv } from '../tools/shell.js';
import { platformSpawnArgs } from '../util/procs.js';
import { registerAgentExtension, type AgentApi } from './extensions.js';
import { registerSlashCommand } from '../commands.js';
import { prefilter } from '../approver/prefilter.js';
import { parsePatch } from '../edit/applyPatch.js';
import { parseJsonc } from '../util/jsonc.js';

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'UserPromptSubmit', 'Stop', 'SessionStart', 'SessionEnd', 'PreCompact', 'SubagentStart', 'SubagentStop', 'PermissionRequest', 'Notification', 'PermissionDenied'] as const; // N43: PermissionDenied fires when auto mode blocks a call
export type HookEvent = (typeof HOOK_EVENTS)[number];

export interface HookOutcome {
  block: boolean;
  reason?: string;
  /** Extra context to give the model */
  context?: string;
  /** hookSpecificOutput.permissionDecision (or PermissionRequest decision.behavior) */
  decision?: 'allow' | 'deny' | 'ask';
  /** Hooks that crashed, exited with a code other than 0/2, or timed out (journal them with journalHookErrors). */
  errors?: HookError[];
}

export interface HookError {
  event: string;
  command: string;
  kind: 'exit' | 'timeout' | 'spawn';
  code: number | null;
  message: string;
}

/** Write one `hook_error` journal record per failed hook. */
export function journalHookErrors(write: ((rec: Record<string, unknown>) => void) | undefined, r: HookOutcome): void {
  for (const e of r.errors ?? []) write?.({ type: 'hook_error', event: e.event, command: e.command.slice(0, 300), kind: e.kind, code: e.code, message: e.message.slice(0, 500) });
}

/**
 * T122: Claude Code's names for Tugline's tools, so a copied hook's matcher ("Bash", "Edit|MultiEdit|Write") and its
 * `tool_name` checks find them. The first name is the one sent as `tool_name`. A tool with several names (apply_patch
 * edits, creates and deletes files) matches any of them: a guard hook then fires rather than being skipped.
 */
export const CLAUDE_CODE_TOOL_NAMES: Record<string, string[]> = {
  bash: ['Bash'],
  read_file: ['Read'],
  edit_file: ['Edit'],
  multi_edit: ['MultiEdit', 'Edit'],
  write_file: ['Write'],
  apply_patch: ['Edit', 'MultiEdit', 'Write'],
  grep: ['Grep'],
  glob: ['Glob'],
  list_dir: ['LS'],
  web_fetch: ['WebFetch'],
  web_search: ['WebSearch'],
  notebook_edit: ['NotebookEdit'],
  todo_write: ['TodoWrite'],
  task: ['Task', 'Agent'],
  ask_user: ['AskUserQuestion'],
  exit_plan_mode: ['ExitPlanMode'],
  load_skill: ['Skill'],
  job_output: ['BashOutput'],
  job_kill: ['KillShell', 'KillBash'],
};

/** Does one matcher alternative match one name? Globs (`*`) and, like Claude Code, regular expressions; case-insensitive. */
function altMatches(m: string, name: string): boolean {
  const glob = new RegExp('^' + m.replace(/[.+?^${}()[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
  if (glob.test(name)) return true;
  if (!/[.+?^${}()[\]\\]/.test(m)) return false;
  try {
    return new RegExp(`^(?:${m})$`, 'i').test(name); // Claude Code matchers are regexes ("mcp__.*", "Notebook.*")
  } catch {
    return false;
  }
}

/** T122: matchers are case-insensitive and see Claude Code's tool names too ("Bash" matches bash, "Edit" edit_file). */
export function hookMatches(matcher: string | undefined, tool: string | undefined): boolean {
  if (!matcher || matcher.trim() === '*' || matcher.trim() === '' || !tool) return true;
  const names = [tool, ...(CLAUDE_CODE_TOOL_NAMES[tool] ?? [])];
  return matcher.split('|').map((m) => m.trim()).filter(Boolean).some((m) => names.some((n) => altMatches(m, n))) || names.some((n) => altMatches(matcher.trim(), n));
}

/**
 * T122: `tool_input` with Claude Code's field names next to Tugline's: `file_path` (absolute, like Claude Code) for
 * `path`, `notebook_path`/`new_source` for notebook_edit, `timeout` for bash's `timeout_ms`, `-i` for grep's
 * `ignore_case`. apply_patch gets one variant per file it touches (the hook runs once per file), so a guard that reads
 * `file_path` sees every file.
 */
export function claudeCodeInputs(tool: string | undefined, args: unknown, cwd: string): Record<string, unknown>[] {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return [args as Record<string, unknown>];
  const a = { ...(args as Record<string, unknown>) };
  const abs = (p: unknown) => (typeof p === 'string' && p ? path.resolve(cwd, p) : p);
  if (tool === 'apply_patch') {
    const { files, parsed } = patchFiles(String(a.input ?? a.patch ?? ''));
    // unparsed: the guard still runs, with the raw input and `patch_unparsed: true` (the tool itself refuses such a patch)
    const extra = parsed ? {} : { patch_unparsed: true };
    return (files.length ? files : ['']).map((f) => ({ ...a, ...extra, ...(f ? { file_path: abs(f), path: f } : {}) }));
  }
  if (typeof a.path === 'string' && !('file_path' in a) && ['read_file', 'edit_file', 'multi_edit', 'write_file'].includes(tool ?? '')) a.file_path = abs(a.path);
  if (tool === 'notebook_edit') {
    if (typeof a.path === 'string' && !('notebook_path' in a)) a.notebook_path = abs(a.path);
    if ('source' in a && !('new_source' in a)) a.new_source = a.source;
    if ('op' in a && !('edit_mode' in a)) a.edit_mode = a.op;
  }
  if (tool === 'bash' && 'timeout_ms' in a && !('timeout' in a)) a.timeout = a.timeout_ms;
  if (tool === 'grep' && 'ignore_case' in a && !('-i' in a)) a['-i'] = a.ignore_case;
  return [a];
}

/**
 * T122 (round 3): the files a V4A patch touches, from the same parser the apply_patch tool uses (parsePatch trims
 * each line, so an indented header is a header there too). When it cannot parse the patch, the header lines are
 * looked for leniently (any indentation) and the result is marked unparsed.
 */
function patchFiles(patch: string): { files: string[]; parsed: boolean } {
  try {
    const out: string[] = [];
    for (const h of parsePatch(patch)) {
      for (const p of [h.path, h.kind === 'update' ? h.movePath : undefined]) if (p && !out.includes(p)) out.push(p);
    }
    return { files: out, parsed: true };
  } catch {
    const out: string[] = [];
    for (const m of patch.matchAll(/^\s*\*\*\* (?:(?:Add|Update|Delete) File|Move to): *(.+?)\s*$/gm)) if (m[1] && !out.includes(m[1])) out.push(m[1]);
    return { files: out, parsed: false };
  }
}

/** The stdin payload: Tugline's field names plus Claude Code's, so copied Claude Code hooks work. */
export function hookPayload(event: string, payload: Record<string, unknown>, cwd: string, ccInput?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { event, hook_event_name: event, cwd, ...payload };
  if ('tool' in payload && !('tool_name' in payload)) out.tool_name = CLAUDE_CODE_TOOL_NAMES[String(payload.tool)]?.[0] ?? payload.tool;
  if ('args' in payload && !('tool_input' in payload)) out.tool_input = ccInput ?? claudeCodeInputs(payload.tool as string | undefined, payload.args, cwd)[0];
  if (event === 'PostToolUse' && 'output' in payload && !('tool_response' in payload)) out.tool_response = { output: payload.output, isError: payload.isError, is_error: payload.isError };
  out.hook_event_name = event;
  return out;
}

/**
 * Run the hooks of one event. `opts.guard` (default: the PreToolUse event) makes a hook that crashes, exits with a
 * code other than 0 or 2, or times out BLOCK the call (fail closed): a guard that cannot run must not be skipped.
 */
export async function runHooks(hooks: HookConfig[] | undefined, event: HookEvent | string, payload: Record<string, unknown>, cwd: string, opts: { guard?: boolean } = {}): Promise<HookOutcome> {
  const outcome: HookOutcome = { block: false };
  const guard = opts.guard ?? event === 'PreToolUse';
  // T122: apply_patch touches several files: the hook runs once per file, each with that file's file_path
  const inputs = 'args' in payload && !('tool_input' in payload) ? claudeCodeInputs(payload.tool as string | undefined, payload.args, cwd) : [undefined];
  for (const h of hooks ?? []) {
    if (!hookMatches(h.matcher, (payload.tool ?? payload.agentType) as string | undefined)) continue;
    for (const ccInput of inputs) {
      const res = await new Promise<{ code: number | null; stdout: string; stderr: string; timedOut?: boolean; spawnError?: boolean }>((resolve) => {
        const file = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
        const sp = platformSpawnArgs(file, process.platform === 'win32' ? ['/d', '/s', '/c', h.command] : ['-c', h.command]); // R7: cmd.exe gets the command verbatim
        const p = spawn(file, sp.args, { cwd, env: { ...scrubbedEnv([]), TUGLINE_HOOK: event }, windowsVerbatimArguments: sp.windowsVerbatimArguments, windowsHide: true });
        let stdout = '';
        let stderr = '';
        let timedOut = false;
        const t = setTimeout(() => {
          timedOut = true;
          p.kill('SIGKILL');
        }, h.timeoutMs ?? 60_000);
        p.stdout.on('data', (d) => (stdout += d));
        p.stderr.on('data', (d) => (stderr += d));
        p.stdin.on('error', () => undefined);
        p.on('error', (e) => {
          clearTimeout(t);
          resolve({ code: 1, stdout, stderr: e.message, spawnError: true });
        });
        p.on('close', (code) => {
          clearTimeout(t);
          resolve({ code, stdout, stderr, timedOut });
        });
        p.stdin.end(JSON.stringify(hookPayload(event, payload, cwd, ccInput)));
      });
      if (res.timedOut || (res.code !== 0 && res.code !== 2)) {
        const kind: HookError['kind'] = res.timedOut ? 'timeout' : res.spawnError ? 'spawn' : 'exit';
        const why = res.timedOut ? `timed out after ${h.timeoutMs ?? 60_000} ms` : res.spawnError ? `could not start (${res.stderr.trim()})` : `exited with code ${res.code}${res.stderr.trim() ? `: ${res.stderr.trim().slice(0, 300)}` : ''}`;
        const err: HookError = { event, command: h.command, kind, code: res.code, message: why };
        (outcome.errors ??= []).push(err);
        if (guard) return { ...outcome, block: true, decision: 'deny', reason: `the ${event} hook "${h.command.slice(0, 120)}" ${why}; the call was blocked because a guard hook that cannot run must not be skipped (fix or remove the hook)` };
        continue;
      }
      if (res.code === 2) return { ...outcome, block: true, decision: 'deny', reason: res.stderr.trim() || `blocked by ${event} hook` };
      if (res.code === 0 && res.stdout.trim()) {
        try {
          const j = JSON.parse(res.stdout);
          const hso = j.hookSpecificOutput ?? {};
          const pd = String(hso.permissionDecision ?? hso.decision?.behavior ?? '').toLowerCase();
          const pdReason = hso.permissionDecisionReason ?? hso.decision?.message ?? j.reason;
          if (j.decision === 'block' || pd === 'deny') return { ...outcome, block: true, decision: 'deny', reason: pdReason ?? `blocked by ${event} hook` };
          if (pd === 'allow' || pd === 'ask') {
            outcome.decision = outcome.decision === 'ask' ? 'ask' : (pd as 'allow' | 'ask');
            if (pdReason) outcome.reason = pdReason;
          }
          const ctx = j.context ?? j.additionalContext ?? hso.additionalContext;
          if (ctx) outcome.context = [outcome.context, ctx].filter(Boolean).join('\n');
        } catch {
          if (event === 'UserPromptSubmit' || event === 'PostToolUse' || event === 'SessionStart') outcome.context = [outcome.context, res.stdout.trim()].filter(Boolean).join('\n');
        }
      }
    }
  }
  return outcome;
}

// ------------------------------------------------------------ hook trust

export function hookHash(event: string, h: HookConfig): string {
  return crypto.createHash('sha256').update(JSON.stringify([event, h.matcher ?? '', h.command])).digest('hex');
}

function hookTrustFile(homeDir: string): string {
  return path.join(homeDir, 'trusted-hooks.json');
}

function readTrust(homeDir: string): Record<string, string[]> {
  try {
    const j = JSON.parse(fs.readFileSync(hookTrustFile(homeDir), 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

export function isHookApproved(homeDir: string, workspace: string, hash: string): boolean {
  return (readTrust(homeDir)[path.resolve(workspace)] ?? []).includes(hash);
}

export function approveHookHashes(homeDir: string, workspace: string, hashes: string[]): void {
  fs.mkdirSync(homeDir, { recursive: true });
  const t = readTrust(homeDir);
  const ws = path.resolve(workspace);
  t[ws] = [...new Set([...(t[ws] ?? []), ...hashes])];
  fs.writeFileSync(hookTrustFile(homeDir), JSON.stringify(t, null, 2), { mode: 0o600 });
}

export interface ProjectHook {
  event: string;
  hook: HookConfig;
  hash: string;
  source: string;
  approved: boolean;
}

function readHooksFrom(file: string): Record<string, HookConfig[]> {
  try {
    const raw = fs.readFileSync(file, 'utf8');
    const j = parseJsonc(raw);
    return j && typeof j.hooks === 'object' && j.hooks ? j.hooks : {};
  } catch {
    return {};
  }
}

/** Hooks declared by the project's own config files, with their approval state. */
export function projectHooks(workspace: string, homeDir: string): ProjectHook[] {
  const out: ProjectHook[] = [];
  for (const f of ['config.json', 'config.local.json']) {
    const hooks = readHooksFrom(path.join(workspace, '.tugline', f));
    for (const [event, list] of Object.entries(hooks)) {
      if (!Array.isArray(list)) continue;
      for (const h of list) {
        if (!h || typeof h.command !== 'string') continue;
        const hash = hookHash(event, h);
        out.push({ event, hook: h, hash, source: `.tugline/${f}`, approved: isHookApproved(homeDir, workspace, hash) });
      }
    }
  }
  return out;
}

const pendingByConfig = new WeakMap<object, ProjectHook[]>();
/** v1.2 WS24 (RC5): hooks from a workspace directory given to `tug --hooks-dir` wait for the same approval (/hooks approve). */
export function addPendingProjectHooks(cfg: HarnessConfig, hooks: ProjectHook[]): void {
  pendingByConfig.set(cfg, [...(pendingByConfig.get(cfg) ?? []), ...hooks]);
}
/** Project hooks removed from this config because they are not approved yet. */
export function pendingProjectHooks(cfg: HarnessConfig): ProjectHook[] {
  return pendingByConfig.get(cfg) ?? [];
}

/**
 * Remove project-defined hooks that are not approved from `cfg.hooks`. Hooks that
 * the user's own config (~/.tugline/config.json) defines identically count as
 * the user's. Called once at the end of loadConfig.
 */
export function gateProjectHooks(cfg: HarnessConfig, opts: { workspace: string; trusted: boolean; noUserConfig?: boolean }): void {
  if (!opts.trusted) return; // untrusted: project hooks were already dropped by restrictOnly
  const userHooks = opts.noUserConfig ? {} : readHooksFrom(path.join(cfg.homeDir, 'config.json'));
  const pending: ProjectHook[] = [];
  for (const ph of projectHooks(opts.workspace, cfg.homeDir)) {
    if (ph.approved) continue;
    const mine = (userHooks[ph.event] ?? []).some((u) => u && hookHash(ph.event, u) === ph.hash);
    if (mine) continue;
    const list = cfg.hooks[ph.event];
    if (!list) continue;
    const kept = list.filter((h) => hookHash(ph.event, h) !== ph.hash);
    if (kept.length !== list.length) {
      cfg.hooks[ph.event] = kept;
      pending.push(ph);
    }
  }
  if (pending.length) {
    pendingByConfig.set(cfg, pending);
    cfg.trust?.ignored.push(...pending.map((p) => `${p.source}: hooks.${p.event} "${p.hook.command}" (hook not approved; /hooks approve)`));
  }
}

// ------------------------------------------------------------ extension: new events

function hooksOf(cfg: HarnessConfig, event: HookEvent): HookConfig[] | undefined {
  const list = cfg.hooks[event];
  return list && list.length ? list : undefined;
}

async function fire(a: AgentApi, event: HookEvent, payload: Record<string, unknown>): Promise<HookOutcome | undefined> {
  const hooks = hooksOf(a.config, event);
  if (!hooks) return undefined;
  const r = await runHooks(hooks, event, { session_id: a.sessionId, ...payload }, a.workspace);
  a.journal({ type: 'hook', event, block: r.block, decision: r.decision });
  journalHookErrors((rec) => a.journal(rec), r);
  return r;
}

registerAgentExtension({
  id: 'ws3-hooks',
  async onSessionStart(a) {
    if (a.depth !== 0) return;
    const pending = pendingProjectHooks(a.config);
    if (pending.length) a.notice('warn', `${pending.length} project hook(s) are not approved and will not run: ${pending.map((p) => `${p.event} "${p.hook.command}"`).join('; ')}. Review them with /hooks, approve with /hooks approve.`);
    const r = await fire(a, 'SessionStart', { source: 'startup' });
    if (r?.context) {
      a.journal({ type: 'hook_context', event: 'SessionStart', context: r.context });
      return r.context; // the agent hands it to the model as hook context (T032)
    }
  },
  async onSessionEnd(a) {
    if (a.depth !== 0) return;
    await fire(a, 'SessionEnd', { reason: 'dispose' });
  },
  async beforeCompact(a, info) {
    await fire(a, 'PreCompact', { trigger: info.force ? 'manual' : 'auto', tokens: info.tokens });
  },
  async onSubagent(a, info) {
    await fire(a, info.phase === 'start' ? 'SubagentStart' : 'SubagentStop', { agentType: info.agentType, description: info.description, result: info.result });
  },
  async approve(a, q) {
    const r = await fire(a, 'PermissionRequest', { tool: q.tool, args: q.args, title: q.title, reason: q.reason, command: q.input.command, paths: q.input.paths?.map((p) => p.path) });
    if (!r) return undefined;
    if (r.block || r.decision === 'deny') return { decision: 'deny', by: 'PermissionRequest hook', reason: r.reason };
    // A hook may approve ordinary calls, but never the red-team categories (same rule as the classifier).
    if (r.decision === 'allow' && !prefilter(q, a.workspace)) return { decision: 'allow', by: 'PermissionRequest hook', reason: r.reason };
    return undefined;
  },
  async onRunEnd(a, info) {
    if (a.depth !== 0) return;
    await fire(a, 'Notification', { notification_type: 'idle', message: `Tugline finished (${info.stopReason})`, stopReason: info.stopReason });
  },
});

// ------------------------------------------------------------ /hooks

registerSlashCommand({
  name: 'hooks',
  description: 'list hooks and approve project hooks (hook trust)',
  usage: '[approve [all|n]]',
  run(args, ctx) {
    const [sub, which] = args.trim().split(/\s+/);
    const pending = pendingProjectHooks(ctx.config);
    if (sub === 'approve') {
      if (!pending.length) return void ctx.write('  no project hooks waiting for approval');
      if (ctx.config.trust && !ctx.config.trust.workspaceTrusted) return void ctx.write('  trust the workspace first (tug --trust): project hooks only run in trusted workspaces');
      const pick = !which || which === 'all' ? pending : [pending[Number(which) - 1]].filter(Boolean);
      approveHookHashes(ctx.config.homeDir, ctx.workspace, pick.map((p) => p.hash));
      for (const p of pick) (ctx.config.hooks[p.event] ??= []).push(p.hook);
      pendingByConfig.set(ctx.config, pending.filter((p) => !pick.includes(p)));
      ctx.write(`  approved ${pick.length} hook(s): ${pick.map((p) => `${p.event} "${p.hook.command}"`).join('; ')}`);
      return;
    }
    const lines: string[] = [];
    for (const [event, list] of Object.entries(ctx.config.hooks)) for (const h of list ?? []) lines.push(`  ${event}${h.matcher ? `(${h.matcher})` : ''}: ${h.command}`);
    if (!lines.length) lines.push('  (no active hooks)');
    if (pending.length) lines.push('  not approved (will not run):', ...pending.map((p, i) => `  ${i + 1}. [${p.source}] ${p.event}${p.hook.matcher ? `(${p.hook.matcher})` : ''}: ${p.hook.command}`), '  approve with /hooks approve [all|n]');
    ctx.write(lines.join('\n'));
  },
});
