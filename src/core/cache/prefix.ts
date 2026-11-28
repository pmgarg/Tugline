/**
 * Stable-prefix guard (v1.1 N10).
 *
 * Prefix caches (llama.cpp `cache_prompt`, vLLM APC, SGLang) reuse a request
 * only up to the first token that differs from the previous one. The order is
 * [model] → system prompt → tool schemas (rendered into the system turn by
 * most chat templates) → history, so a change early in that order re-processes
 * everything after it. Two parts:
 *
 * 1. **Detection.** Before each turn the guard snapshots the model, the system
 *    prompt (split into its sections), the tool list and a hash per history
 *    message, and compares with the previous turn of the same agent. Any
 *    difference emits one `cache_break` event naming its causes: `mode`,
 *    `memory` (project instructions), `overlay` (model notes), `skills`,
 *    `environment`, `tools added/removed`, `tool order`, `tool schema`,
 *    `compaction`, `history rewrite`, `model`… A normal loop (append-only
 *    history, same prompt and tools) produces none.
 *
 * 2. **Prevention.** The system prompt is rebuilt at the start of every run
 *    (memory or mode may have changed), but its Environment section carries
 *    volatile lines: the date and the git status, which change whenever the
 *    agent edits a file. They never stay in the system prompt that is sent:
 *    `stabilizeSystemPrompt` takes them out (so the prompt and the tool list
 *    are byte-identical across runs, chats and days) and returns them as an
 *    `<environment>` note (or, when they changed, an `<environment_update>`
 *    note) that rides on the user's message; history is append-only, so the
 *    cache stays valid. Any other change (memory, mode, skills, overlay…)
 *    uses the fresh prompt and is reported.
 *    The lines are recognised by the prefixes below, which prompt.ts builds
 *    them from: there is one definition of their wording (T082).
 */
import crypto from 'node:crypto';
import type { ChatMessage, ToolSpec } from '../types.js';
import { contentToText, estimateMessagesTokens, estimateTokens } from '../util/text.js';

const sha = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

// ------------------------------------------------------------ system prompt sections

/** T082: the wording of the volatile Environment lines, shared with prompt.ts (which builds them) so the two cannot drift apart. */
export const ENV_OS_DATE_PREFIX = '- OS: ';
export const ENV_GIT_BRANCH = 'git branch:';
export const ENV_NOT_GIT = 'not a git repository';
/** The "OS …; date: YYYY-MM-DD" environment line. */
export const envOsDateLine = (osText: string, date: string): string => `${ENV_OS_DATE_PREFIX}${osText}; date: ${date}`;
const escRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OS_DATE_LINE = new RegExp(`^${escRe(ENV_OS_DATE_PREFIX)}.*; date: \\d{4}-\\d{2}-\\d{2}`);
const GIT_START_LINE = new RegExp(`^- (${escRe(ENV_GIT_BRANCH)}|${escRe(ENV_NOT_GIT)})`);

const MODE_LINE = /\n\nPermission mode: [^\n]*$/;

const SECTION_CAUSE: [RegExp, string][] = [
  [/^# (How to work|Rules)\b/, 'rules'],
  [/^# Environment\b/, 'environment'],
  [/^# Model notes\b/, 'overlay'],
  [/^# Project instructions\b/, 'memory'],
  [/^# Available skills\b/, 'skills'],
  [/^# Custom subagent types\b/, 'subagents'],
  [/^# Deferred tools\b/, 'deferred tools'],
  [/^# (Output style|Style)\b/i, 'output style'],
];

/** The headings prompt.ts writes right after the project instructions (see buildSystemPrompt). */
const AFTER_MEMORY = /^# (Untrusted project|Project rules|Available skills|Custom subagent types|Deferred tools|Output style:)/;

/** The system prompt as named sections (prompt.ts joins parts with blank lines; each part after the role starts with "# "). */
export function systemSections(system: string): Map<string, string> {
  const out = new Map<string, string>();
  let body = system;
  const mode = body.match(MODE_LINE);
  if (mode) {
    out.set('mode', mode[0].trim());
    body = body.slice(0, mode.index);
  }
  const parts = body.split(/\n\n(?=# )/);
  out.set('role', parts[0] ?? '');
  let last = '';
  for (const p of parts.slice(1)) {
    const heading = p.split('\n', 1)[0];
    // T130: after the project-instructions section only the sections prompt.ts writes next can start a new section; any other
    // "# Heading" (even "# Rules" or "# Environment") is a line of AGENTS.md / MEMORY.md and belongs to the memory section
    if (last === 'memory' && !AFTER_MEMORY.test(heading)) {
      out.set(last, `${out.get(last)}\n\n${p}`);
      continue;
    }
    let name = SECTION_CAUSE.find(([re]) => re.test(heading))?.[1] ?? heading.replace(/^#\s*/, '').toLowerCase().slice(0, 40);
    while (out.has(name)) name += "'";
    out.set(name, p);
    last = name;
  }
  return out;
}

// ------------------------------------------------------------ snapshots and diffs

export interface PrefixSnapshot {
  model: string;
  system: string;
  sections: Map<string, string>;
  tools: { name: string; hash: string }[];
  history: string[];
}

export function messageHash(m: ChatMessage): string {
  return sha(JSON.stringify([m.role, m.content, m.tool_calls ?? null, m.tool_call_id ?? null, m.name ?? null, m.reasoning_content ?? null]));
}

export function takeSnapshot(model: string, messages: ChatMessage[], tools: ToolSpec[]): PrefixSnapshot {
  const system = messages[0]?.role === 'system' ? contentToText(messages[0].content) : '';
  const hist = messages[0]?.role === 'system' ? messages.slice(1) : messages;
  return {
    model,
    system,
    sections: systemSections(system),
    tools: tools.map((t) => ({ name: t.name, hash: sha(JSON.stringify([t.name, t.description, t.parameters])) })),
    history: hist.map(messageHash),
  };
}

export interface PrefixBreak {
  scope: ('model' | 'system' | 'tools' | 'history')[];
  causes: string[];
  detail: string;
  invalidatedTokens: number;
}

/**
 * What changed between two consecutive turns, in prefix order. `compacted`:
 * a compaction ran since `prev` (history changes are then attributed to it).
 */
export function diffSnapshots(prev: PrefixSnapshot, cur: PrefixSnapshot, messages: ChatMessage[], tools: ToolSpec[], compacted = false): PrefixBreak | undefined {
  const scope: PrefixBreak['scope'] = [];
  const causes: string[] = [];
  const details: string[] = [];
  const add = (s: PrefixBreak['scope'][number], cause: string, detail?: string) => {
    if (!scope.includes(s)) scope.push(s);
    if (!causes.includes(cause)) causes.push(cause);
    if (detail) details.push(detail);
  };
  if (prev.model !== cur.model) add('model', 'model', `model ${prev.model} → ${cur.model}`);
  if (prev.system !== cur.system) {
    const names = new Set([...prev.sections.keys(), ...cur.sections.keys()]);
    const changed = [...names].filter((n) => prev.sections.get(n) !== cur.sections.get(n));
    for (const n of changed) add('system', n.replace(/'+$/, ''), `${n}: ${!prev.sections.has(n) ? 'added' : !cur.sections.has(n) ? 'removed' : 'changed'}`);
    if (!changed.length) add('system', 'system prompt', 'system prompt changed');
  }
  const pn = prev.tools.map((t) => t.name);
  const cn = cur.tools.map((t) => t.name);
  if (pn.join('\u0000') !== cn.join('\u0000') || prev.tools.some((t, i) => t.hash !== cur.tools[i]?.hash)) {
    const added = cn.filter((n) => !pn.includes(n));
    const removed = pn.filter((n) => !cn.includes(n));
    if (added.length) add('tools', 'tools added', `tools added: ${added.join(', ')}`);
    if (removed.length) add('tools', 'tools removed', `tools removed: ${removed.join(', ')}`);
    if (pn.filter((x) => cn.includes(x)).join('\u0000') !== cn.filter((x) => pn.includes(x)).join('\u0000')) add('tools', 'tool order', 'tool order changed');
    const schema = cur.tools.filter((t) => {
      const p = prev.tools.find((x) => x.name === t.name);
      return p && p.hash !== t.hash;
    });
    if (schema.length) add('tools', 'tool schema', `tool schema changed: ${schema.map((t) => t.name).join(', ')}`);
  }
  let at = -1;
  const n = Math.min(prev.history.length, cur.history.length);
  for (let i = 0; i < n; i++) if (prev.history[i] !== cur.history[i]) {
    at = i;
    break;
  }
  if (at < 0 && cur.history.length < prev.history.length) at = cur.history.length;
  if (at >= 0) add('history', compacted ? 'compaction' : 'history rewrite', `${compacted ? 'compaction' : 'history rewritten'} from message ${at + 1}`);
  if (!scope.length) return undefined;
  const hist = messages[0]?.role === 'system' ? messages.slice(1) : messages;
  const fromHistory = scope.length === 1 && scope[0] === 'history';
  const invalidatedTokens = fromHistory ? estimateMessagesTokens(hist.slice(Math.max(0, at))) : estimateMessagesTokens(messages) + (scope.includes('system') || scope.includes('model') || scope.includes('tools') ? estimateTokens(JSON.stringify(tools)) : 0);
  return { scope, causes, detail: details.join('; '), invalidatedTokens };
}

// ------------------------------------------------------------ prevention: stable environment

/** The Environment section's volatile part: the OS/date line and the git summary to the end of the section. */
export function volatileEnvironment(system: string): { normalized: string; volatile: string } | undefined {
  const m = system.match(/(^|\n\n)# Environment\n[\s\S]*?(?=\n\n|$)/);
  if (!m || m.index === undefined) return undefined;
  const start = m.index + m[1].length;
  const section = m[0].slice(m[1].length);
  const lines = section.split('\n');
  const vol: string[] = [];
  const keep: string[] = [];
  let inGit = false;
  for (const l of lines) {
    if (GIT_START_LINE.test(l)) inGit = true;
    if (inGit || OS_DATE_LINE.test(l)) vol.push(l);
    else keep.push(l);
  }
  if (!vol.length) return undefined;
  const normalized = system.slice(0, start) + keep.join('\n') + '\n<volatile>' + system.slice(start + section.length);
  return { normalized, volatile: vol.join('\n') };
}

/** The system prompt without its volatile environment lines (what is sent when promptCache.stableEnvironment is on). */
export function stableSystemPrompt(fresh: string, enabled = true): string {
  const f = enabled ? volatileEnvironment(fresh) : undefined;
  return f ? f.normalized.replace('\n<volatile>', '') : fresh;
}

/** The text of a message's content (string or parts). */
const textOf = (c: unknown): string => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => (p?.type === 'text' ? p.text : '')).join('\n') : '');

/**
 * The volatile environment the conversation already shows the model: the last <environment> or
 * <environment_update> block in its user messages. Read from the history itself, so a cleared, truncated, edited,
 * compacted or resumed conversation shows it again exactly when its block is gone.
 */
export function shownEnvironment(messages: { role: string; content: unknown }[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role !== 'user') continue;
    const text = textOf(messages[i].content);
    const env = /<environment>\n([\s\S]*?)\n<\/environment>/.exec(text)?.[1] ?? /<environment_update>\n[^\n]*\n([\s\S]*?)\n<\/environment_update>/.exec(text)?.[1];
    if (env !== undefined) return env;
  }
  return undefined;
}

/**
 * Called when a run starts with the conversation so far and the freshly built system prompt.
 *
 * The volatile environment lines (OS/date, git branch and status, recent commits) never go in the system prompt:
 * the system prompt and the tool list are then byte-identical across runs, chats and days, and a model server's
 * prefix cache (vLLM, llama.cpp, Ollama, SGLang) keeps them, so a new chat does not re-process thousands of
 * tokens. Those lines ride on the user message instead: in full when the conversation does not show them, then only
 * when they changed. (They used to be in the system prompt of each new chat, so every new chat after a commit or on
 * a new day missed the cache from the Environment section on, the whole tool list included.)
 */
export function stabilizeSystemPrompt(history: { role: string; content: unknown }[], fresh: string, enabled = true): { system: string; note?: string } {
  const f = volatileEnvironment(fresh);
  if (!enabled || !f) return { system: fresh };
  const system = stableSystemPrompt(fresh);
  const shown = shownEnvironment(history);
  if (shown === f.volatile) return { system };
  if (shown === undefined) return { system, note: `<environment>\n${f.volatile}\n</environment>` };
  return {
    system,
    note: `<environment_update>\nThe environment changed since it was last shown. Current state:\n${f.volatile}\n</environment_update>`,
  };
}
