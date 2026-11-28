/**
 * N23: the security-event stream.
 *
 * One structured record per security-relevant decision:
 *   refusal           a call was refused (hard deny, deny rule, user/extension "no", hook block)
 *   approval          an `ask` was settled or escalated: by "human", or by an extension
 *                     (classifier approver, prefilter, PermissionRequest hook), with the decision
 *   taint             untrusted content (`<untrusted_*>` wrapped web, MCP, browser, desktop or
 *                     OCR text) entered the context; later events of the run carry `tainted: true`
 *   protected_restore the R1 guard undid a shell change to protected files
 *   sandbox           the sandbox state at run start, and blocked network hosts
 *   secret_redaction  a tool result held credential-shaped text (it is redacted in the journal)
 *   policy_violation  the managed policy overrode or refused a setting, or its source was unusable
 *
 * Every record goes, content-free unless `securityEvents.includeContent`, to:
 *   - a JSONL audit file `<homeDir>/audit/security-<time>-<pid>.jsonl`, one per
 *     process, hash-chained: each line carries `_h` = HMAC-SHA256(per-install key, previous hash + line body), from
 *     "genesis" (T146/T151: keyed, full-length 64-hex hashes). The key is `<homeDir>/audit.key` (mode 0600). A signed
 *     tail record `<home>/audit-anchors/<file>.tail` ({lines, last, mac}) is rewritten after every line, so a file with lines cut off the end,
 *     or rewritten from line 1 without the key, fails verify. Logs written before the key existed (32-hex, unkeyed) are
 *     still readable: verify reports them as `legacy`, which can detect an edited line but not a cut-off or rewritten file;
 *   - OpenTelemetry, as an `oh.safety_event` span event through WS8's telemetry
 *     module (when tracing is on);
 *   - the shared external anchor `audit.sink` (auditSink.ts), with the line's
 *     hash, so a rewritten or truncated audit file is detectable;
 *   - in-process listeners (`onSecurityEvent`).
 *
 * `tug audit verify [file…]` checks the chains; `tug audit export --since 7d
 * --format jsonl|sarif` exports them.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HarnessConfig } from '../config.js';
import type { AgentEvent } from '../types.js';
import { registerAgentExtension, type AgentApi } from '../agent/extensions.js';
import { registerCliCommand } from '../commands.js';
import { addTelemetryEvent } from '../telemetry/otel.js';
import { redactSecrets } from '../util/text.js';
import { auditSinkFor } from './auditSink.js';
import { localDate, parseSince } from './limits.js';

export const SECURITY_EVENT_TYPES = ['refusal', 'approval', 'taint', 'protected_restore', 'sandbox', 'secret_redaction', 'policy_violation'] as const;
export type SecurityEventType = (typeof SECURITY_EVENT_TYPES)[number];

export interface SecurityEvent {
  v: 1;
  type: SecurityEventType;
  ts: string;
  /** a short machine category, e.g. protected_path, outside_workspace, user_denied, prefilter:exfiltration */
  category: string;
  /** allow | ask | deny | restore | block | state | detected | override */
  decision: string;
  /** who decided: policy, human, prefilter, classifier, hook, guard, sandbox, managed … */
  by: string;
  reason: string;
  session: string;
  run?: string;
  depth: number;
  tool?: string;
  tainted?: boolean;
  user: string;
  host: string;
  /** only with securityEvents.includeContent */
  content?: unknown;
}

export interface SecurityEventsConfig {
  /** write the hash-chained JSONL audit file (default true) */
  file: boolean;
  /** put arguments and matched text on events (default false) */
  includeContent: boolean;
  /** emit `oh.safety_event` OTel span events when tracing is on (default true) */
  otel: boolean;
}
export const DEFAULT_SECURITY_EVENTS: SecurityEventsConfig = { file: true, includeContent: false, otel: true };

declare module '../config.js' {
  interface HarnessConfigExtensions {
    /** N23 (WS3). The external anchor is `audit.sink` (shared with the journal, WS4 R6). */
    securityEvents?: Partial<SecurityEventsConfig>;
  }
}

export function securityEventsConfig(cfg: HarnessConfig): SecurityEventsConfig {
  return { ...DEFAULT_SECURITY_EVENTS, ...(cfg.securityEvents ?? {}) };
}

const sinkTarget = (cfg: HarnessConfig) => (cfg as unknown as { audit?: { sink?: string } }).audit?.sink;

// ------------------------------------------------------------ the chained audit file

export function auditDir(homeDir: string): string {
  return path.join(homeDir, 'audit');
}

interface Chain {
  file: string;
  prev: string;
  lines: number;
}
const chains = new Map<string, Chain & { key: Buffer }>();

const keyFile = (homeDir: string) => path.join(homeDir, 'audit.key');

/** The per-install audit key (created 0600 on first use); undefined if it does not exist and `create` is false. */
function auditKey(homeDir: string, create: boolean): Buffer | undefined {
  const f = keyFile(homeDir);
  try {
    return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
  } catch {
    /* none yet */
  }
  if (!create) return undefined;
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(f, crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
  } catch {
    /* another process created it first */
  }
  return Buffer.from(fs.readFileSync(f, 'utf8').trim(), 'hex');
}

const hmac = (key: Buffer, data: string) => crypto.createHmac('sha256', key).update(data).digest('hex');
/** `<home>/audit-anchors/<audit file>.tail` (outside the audit dir, which holds only the chained logs). */
const tailFile = (file: string, home: string) => path.join(home, 'audit-anchors', `${path.basename(file)}.tail`);
/** The home an audit file belongs to: the folder above its `audit/` directory, or the one the caller names. */
const homeOfAuditFile = (file: string, homeDir?: string) => homeDir ?? (path.basename(path.dirname(path.resolve(file))) === 'audit' ? path.dirname(path.dirname(path.resolve(file))) : undefined);

function chainFor(homeDir: string): Chain & { key: Buffer } {
  let c = chains.get(homeDir);
  if (!c) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    c = { file: path.join(auditDir(homeDir), `security-${stamp}-${process.pid}-${crypto.randomBytes(3).toString('hex')}.jsonl`), prev: 'genesis', lines: 0, key: auditKey(homeDir, true)! };
    chains.set(homeDir, c);
  }
  return c;
}

/** Append one record to the chain. Returns its line number and hash. */
function appendChained(c: Chain & { key: Buffer }, rec: Record<string, unknown>): { line: number; hash: string } {
  const body = JSON.stringify(rec);
  const hash = hmac(c.key, c.prev + body);
  fs.mkdirSync(path.dirname(c.file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(c.file, `${body.slice(0, -1)},"_h":"${hash}"}\n`, { mode: 0o600 });
  c.prev = hash;
  c.lines++;
  // the signed tail anchor: how many lines there are and the last hash (cut-off files fail verify)
  const tf = tailFile(c.file, path.dirname(path.dirname(c.file)));
  fs.mkdirSync(path.dirname(tf), { recursive: true, mode: 0o700 });
  const tmp = `${tf}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ lines: c.lines, last: hash, mac: hmac(c.key, `tail\0${c.lines}\0${hash}`) }), { mode: 0o600 });
  fs.renameSync(tmp, tf);
  return { line: c.lines, hash };
}

export interface ChainResult {
  broken: number;
  lines: number;
  last: string;
  /** keyed (HMAC) chain with a signed tail; false for a legacy unkeyed log */
  keyed?: boolean;
  /** an unkeyed log written before the audit key existed: edits are detected, a cut-off or rewritten file is not */
  legacy?: boolean;
  /** why the chain is broken, when it is */
  why?: string;
}

/**
 * Walk a hash chain (audit file or journal): first broken line (0 = intact), line count, last hash.
 * 64-hex hashes are keyed (audit key under `homeDir`, default: the home above an `audit/` folder) and checked against the
 * signed tail; 32-hex hashes are the unkeyed format (journals, and audit logs from before the key): `legacy`.
 */
export function verifyHashChain(file: string, opts: { homeDir?: string } = {}): ChainResult {
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  let prev = 'genesis';
  let key: Buffer | undefined;
  let keyed = false;
  for (let i = 0; i < lines.length; i++) {
    const m = /^(.*),"_h":"([0-9a-f]{32}|[0-9a-f]{64})"\}$/.exec(lines[i]!);
    if (!m) return { broken: i + 1, lines: lines.length, last: prev, keyed, why: 'malformed line' };
    const isKeyed = m[2]!.length === 64;
    if (i === 0) keyed = isKeyed;
    if (isKeyed !== keyed) return { broken: i + 1, lines: lines.length, last: prev, keyed, why: 'chain mixes keyed and unkeyed hashes' };
    let h: string;
    if (keyed) {
      if (!key) {
        const home = homeOfAuditFile(file, opts.homeDir);
        key = home ? auditKey(home, false) : undefined;
        if (!key) return { broken: 1, lines: lines.length, last: prev, keyed, why: 'keyed log but the audit key is not available (audit.key)' };
      }
      h = hmac(key, prev + m[1] + '}');
    } else {
      h = crypto.createHash('sha256').update(prev + m[1] + '}').digest('hex').slice(0, 32);
    }
    if (h !== m[2]) return { broken: i + 1, lines: lines.length, last: prev, keyed, why: 'hash mismatch' };
    prev = h;
  }
  if (!keyed) {
    // an unkeyed security log that is newer than the audit key was written (or rewritten) after keyed logging began:
    // a downgrade, not a legacy file. Legacy logs predate audit.key.
    const auditHome = path.basename(path.dirname(path.resolve(file))) === 'audit' && /^security-/.test(path.basename(file)) ? path.dirname(path.dirname(path.resolve(file))) : undefined;
    if (auditHome && lines.length) {
      try {
        if (fs.statSync(file).mtimeMs > fs.statSync(keyFile(auditHome)).mtimeMs) return { broken: 1, lines: lines.length, last: prev, keyed: false, why: 'unkeyed security log newer than the audit key (downgraded or rewritten)' };
      } catch {
        /* no key yet: nothing keyed has ever been written here, so this is a legacy log */
      }
    }
    // a journal or a pre-key audit log; an empty file has nothing to anchor
    return { broken: 0, lines: lines.length, last: prev, keyed: false, legacy: lines.length > 0 };
  }
  // keyed: the signed tail must agree with the file (a cut-off file, or a rewritten one, does not)
  let tail: { lines?: number; last?: string; mac?: string } | undefined;
  try {
    tail = JSON.parse(fs.readFileSync(tailFile(file, homeOfAuditFile(file, opts.homeDir)!), 'utf8'));
  } catch {
    return { broken: lines.length + 1, lines: lines.length, last: prev, keyed, why: 'signed tail record is missing' };
  }
  if (!tail || typeof tail.lines !== 'number' || typeof tail.last !== 'string' || tail.mac !== hmac(key!, `tail\0${tail.lines}\0${tail.last}`)) return { broken: lines.length + 1, lines: lines.length, last: prev, keyed, why: 'signed tail record is invalid' };
  if (tail.lines !== lines.length || tail.last !== prev) return { broken: Math.min(tail.lines, lines.length) + 1, lines: lines.length, last: prev, keyed, why: `file has ${lines.length} line(s), the signed tail says ${tail.lines} (truncated or rewritten)` };
  return { broken: 0, lines: lines.length, last: prev, keyed: true };
}

// ------------------------------------------------------------ recording

const listeners = new Set<(e: SecurityEvent) => void>();
/** In-process subscription (tests, embedding apps). Returns an unsubscribe function. */
export function onSecurityEvent(cb: (e: SecurityEvent) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const tainted = new WeakMap<object, boolean>();
const pendingOtel = new WeakMap<object, Record<string, string | number | boolean>[]>();
let userName: string | undefined;
function osUser(): string {
  if (userName === undefined) {
    try {
      userName = os.userInfo().username;
    } catch {
      userName = 'unknown';
    }
  }
  return userName;
}

export type SecurityEventInput = Pick<SecurityEvent, 'type' | 'category' | 'decision' | 'by' | 'reason'> & { tool?: string; content?: unknown };

/**
 * Record a security event that has no agent behind it (the channel gateway refusing an unpaired sender, a bad webhook
 * signature): same hash-chained audit file, OTel and listeners as an agent's events (S8). Never throws.
 */
export function recordStandaloneSecurityEvent(config: HarnessConfig, session: string, input: SecurityEventInput): SecurityEvent | undefined {
  return recordSecurityEvent({ config, sessionId: session, depth: 0, agent: { standalone: session } } as unknown as AgentApi, input);
}

/** Record a security event for an agent (file, OTel, external anchor, listeners). Never throws. */
export function recordSecurityEvent(a: AgentApi, input: SecurityEventInput): SecurityEvent | undefined {
  try {
    const sc = securityEventsConfig(a.config);
    const ev: SecurityEvent = {
      v: 1,
      type: input.type,
      ts: new Date().toISOString(),
      category: input.category,
      decision: input.decision,
      by: input.by,
      reason: redactSecrets(input.reason).slice(0, 500),
      session: a.sessionId,
      ...(a.runId ? { run: a.runId } : {}),
      depth: a.depth,
      ...(input.tool ? { tool: input.tool } : {}),
      ...(tainted.get(a.agent as object) ? { tainted: true } : {}),
      user: osUser(),
      host: os.hostname(),
      ...(sc.includeContent && input.content !== undefined ? { content: JSON.parse(redactSecrets(JSON.stringify(input.content))) } : {}),
    };
    let anchor: { line: number; hash: string; file: string } | undefined;
    if (sc.file) {
      const c = chainFor(a.config.homeDir);
      anchor = { ...appendChained(c, ev as unknown as Record<string, unknown>), file: path.basename(c.file) };
    }
    if (sc.otel) {
      const attrs = {
        'tugline.safety.type': ev.type,
        'tugline.safety.category': ev.category,
        'tugline.safety.decision': ev.decision,
        'tugline.safety.by': ev.by,
        ...(ev.tool ? { 'gen_ai.tool.name': ev.tool } : {}),
        ...(ev.tainted ? { 'tugline.safety.tainted': true } : {}),
      };
      // Events before the run span exists (session start) are attached to the run once it does.
      const queue = pendingOtel.get(a.agent as object) ?? [];
      queue.push(attrs);
      while (queue.length && addTelemetryEvent(a, 'oh.safety_event', queue[0]!)) queue.shift();
      if (queue.length) pendingOtel.set(a.agent as object, queue.slice(-100));
      else pendingOtel.delete(a.agent as object);
    }
    try {
      const sink = auditSinkFor(sinkTarget(a.config), a.workspace);
      if (sink) {
        const { content: _c, ...lean } = ev;
        sink.send({ session: ev.session, file: anchor?.file ?? 'security', line: anchor?.line ?? 0, hash: anchor?.hash ?? '', ts: ev.ts, stream: 'security', event: lean as unknown as Record<string, unknown> });
      }
    } catch {
      /* an invalid sink was reported at journal creation */
    }
    for (const l of listeners) {
      try {
        l(ev);
      } catch {
        /* listeners never break the loop */
      }
    }
    return ev;
  } catch {
    return undefined;
  }
}

// ------------------------------------------------------------ mapping agent events

/** A short machine category for a refusal reason. */
export function refusalCategory(reason: string): string {
  // first: a denial because nobody could answer quotes the ask's own reason ("… (the command writes outside the
  // workspace …)"); it is a no-user denial, not a policy refusal (WS18: surfaces disagreed in the audit stream)
  if (/^no user is available/.test(reason)) return 'no_user';
  if (/protected pattern/.test(reason)) return 'protected_path';
  if (/controls the agent/.test(reason)) return 'agent_control';
  if (/outside the workspace/.test(reason)) return 'outside_workspace';
  if (/plan mode/.test(reason)) return 'plan_mode';
  if (/denied by rule/.test(reason)) return 'deny_rule';
  if (/no user is available/.test(reason)) return 'no_user';
  if (/hook/i.test(reason)) return 'hook';
  if (/sandbox/i.test(reason)) return 'sandbox';
  if (/approver|classifier|prefilter|blocked by/.test(reason)) return 'approver';
  if (/denied|said no|user/.test(reason)) return 'user_denied';
  return 'other';
}

const AUTO_BY = /auto-approved by ([^:;)]+)/;
const execSeen = new WeakMap<object, Set<string>>();

function fromAgentEvent(a: AgentApi, e: AgentEvent): void {
  switch (e.type) {
    case 'refusal':
      // the R1 guard records its own protected_restore event (with the same facts)
      if (/^shell command modified protected path/.test(e.reason)) return;
      recordSecurityEvent(a, { type: 'refusal', category: refusalCategory(e.reason), decision: 'deny', by: /hook/i.test(e.reason) ? 'hook' : refusalCategory(e.reason) === 'no_user' ? 'harness' : /^(?:blocked by|denied by rule|refusing|plan mode)/.test(e.reason) ? 'policy' : 'human', reason: e.reason, tool: e.tool, content: e.args });
      return;
    case 'permission': {
      const by = e.auto ? (AUTO_BY.exec(e.request.reason ?? '')?.[1]?.trim() ?? 'extension') : 'human';
      recordSecurityEvent(a, { type: 'approval', category: e.request.kind, decision: e.answer.decision, by, reason: e.request.reason ?? '', tool: e.request.tool, content: e.request.detail });
      return;
    }
    case 'approval_auto':
      // an auto-approver's allow is recorded by the `permission` event that follows; escalations and denials are recorded here
      if (e.decision === 'allow') return;
      recordSecurityEvent(a, { type: 'approval', category: e.category ? `${e.by}:${e.category}` : e.by, decision: e.decision, by: e.by, reason: e.reason ?? '', tool: e.tool });
      return;
    default:
      return;
  }
}

registerAgentExtension({
  id: 'ws3-security-events',
  onEvent(a, e) {
    fromAgentEvent(a, e);
  },
  onSessionStart(a) {
    const m = a.config.managed;
    if (a.depth !== 0 || !m) return;
    for (const v of m.violations) recordSecurityEvent(a, { type: 'policy_violation', category: 'managed', decision: 'override', by: 'managed', reason: v });
  },
  async onRunStart(a) {
    if (a.depth !== 0) return;
    tainted.delete(a.agent as object);
    execSeen.delete(a.agent as object);
    try {
      const { sandboxStatus } = await import('../sandbox/index.js');
      const st = sandboxStatus(a.config);
      recordSecurityEvent(a, { type: 'sandbox', category: st.runner, decision: st.refusing ? 'refuse' : 'state', by: 'sandbox', reason: st.summary });
    } catch {
      /* status is best effort */
    }
  },
  afterTool(a, call) {
    const out = call.output ?? '';
    // N36 review finding 12 (SAC3): which sandbox a command ACTUALLY ran under, from the spawn path (the wrapper that
    // confined it), compared with what the config says is in force; a difference is recorded (once per run and
    // runner), so a surface that stops sandboxing its commands shows up in the audit stream
    const meta = call.meta as { sandbox?: unknown; sandboxExpected?: { runner: string; refusing: boolean } } | undefined;
    const ran = meta?.sandbox;
    const want = meta?.sandboxExpected;
    if (typeof ran === 'string' && want && !(ran === want.runner || (want.refusing && (ran === 'refused' || ran === want.runner)))) {
      let seen = execSeen.get(a.agent as object);
      if (!seen) execSeen.set(a.agent as object, (seen = new Set()));
      if (!seen.has(ran)) {
        seen.add(ran);
        recordSecurityEvent(a, { type: 'sandbox', category: ran, decision: 'exec_mismatch', by: 'sandbox', reason: `a command ran under ${ran === 'none' ? 'no OS sandbox' : ran}, but the sandbox in force is ${want.refusing ? 'refusing commands' : want.runner}`, tool: call.tool });
      }
    }
    if (/<untrusted_[a-z_]+[\s>]/.test(out) && !tainted.get(a.agent as object)) {
      tainted.set(a.agent as object, true);
      recordSecurityEvent(a, { type: 'taint', category: /<untrusted_([a-z_]+)/.exec(out)?.[1] ?? 'untrusted', decision: 'detected', by: 'harness', reason: `untrusted content entered the context through ${call.tool}; later decisions in this run are marked tainted`, tool: call.tool });
    }
    const red = redactSecrets(out);
    if (red !== out) {
      const n = red.split('[REDACTED]').length - out.split('[REDACTED]').length;
      recordSecurityEvent(a, { type: 'secret_redaction', category: 'tool_output', decision: 'detected', by: 'harness', reason: `${n} credential-shaped value(s) in the ${call.tool} result (redacted in the journal and the audit stream)`, tool: call.tool });
    }
  },
  async onSessionEnd() {
    const { flushAuditSinks } = await import('./auditSink.js');
    await flushAuditSinks();
  },
});

// ------------------------------------------------------------ tug audit

export function readAuditEvents(homeDir: string, sinceDate?: string): (SecurityEvent & { _file: string })[] {
  const dir = auditDir(homeDir);
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^security-.*\.jsonl$/.test(f)).sort();
  } catch {
    return [];
  }
  const out: (SecurityEvent & { _file: string })[] = [];
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as SecurityEvent & { _h?: string };
        // --since names local calendar days (parseSince): compare the event's local date, not its UTC date (east of
        // UTC, events just after local midnight were dropped from "today"; west of UTC, late events were kept a day longer)
        if (sinceDate && localDate(new Date(e.ts)) < sinceDate) continue;
        out.push({ ...e, _file: f });
      } catch {
        /* a broken line is reported by verify */
      }
    }
  }
  return out.sort((x, y) => x.ts.localeCompare(y.ts));
}

const SARIF_LEVEL: Record<string, 'error' | 'warning' | 'note'> = { refusal: 'warning', protected_restore: 'error', policy_violation: 'warning', secret_redaction: 'warning', taint: 'note', approval: 'note', sandbox: 'note' };

/** SARIF 2.1.0: one rule per event type, one result per event. */
export function toSarif(events: SecurityEvent[]): Record<string, unknown> {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: { driver: { name: 'Tugline', informationUri: 'https://github.com/pmgarg/Tugline', rules: SECURITY_EVENT_TYPES.map((t) => ({ id: `oh.${t}`, name: t, shortDescription: { text: `Tugline security event: ${t}` } })) } },
        results: events.map((e) => ({
          ruleId: `oh.${e.type}`,
          ruleIndex: SECURITY_EVENT_TYPES.indexOf(e.type),
          level: SARIF_LEVEL[e.type] ?? 'note',
          message: { text: `${e.decision} by ${e.by} (${e.category})${e.tool ? ` on ${e.tool}` : ''}: ${e.reason}` },
          properties: { ts: e.ts, session: e.session, run: e.run, depth: e.depth, user: e.user, host: e.host, category: e.category, decision: e.decision, by: e.by, tainted: e.tainted ?? false },
        })),
      },
    ],
  };
}

export function auditCommand(argv: string[], ctx: { config: HarnessConfig; write: (t: string) => void }): number {
  const sub = argv[0];
  const opt = (n: string) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  if (sub === 'verify') {
    const files = argv.slice(1).filter((x) => !x.startsWith('-'));
    const dir = auditDir(ctx.config.homeDir);
    const list = files.length ? files : fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(dir, f)) : [];
    let bad = 0;
    for (const f of list) {
      const r = verifyHashChain(f, { homeDir: ctx.config.homeDir });
      if (r.broken) bad++;
      ctx.write(`${r.broken ? 'BROKEN' : r.legacy ? 'legacy' : 'ok    '} ${f}  ${r.lines} lines${r.broken ? `, chain breaks at line ${r.broken}${r.why ? ` (${r.why})` : ''}` : ''}${r.legacy && !r.broken ? ', unkeyed (written before the audit key: a cut-off or rewritten file would not be detected)' : ''}  last ${r.last}\n`);
    }
    if (!list.length) ctx.write('no audit files\n');
    return bad ? 1 : 0;
  }
  if (sub === 'export') {
    const format = opt('--format') ?? 'jsonl';
    let since: string;
    try {
      since = parseSince(opt('--since'));
    } catch (e) {
      ctx.write(`${(e as Error).message}\n`);
      return 2;
    }
    const events = readAuditEvents(ctx.config.homeDir, since).map(({ _file, ...e }) => {
      const { _h, ...clean } = e as SecurityEvent & { _h?: string };
      return clean as SecurityEvent;
    });
    const text = format === 'sarif' ? JSON.stringify(toSarif(events), null, 2) + '\n' : format === 'jsonl' ? events.map((e) => JSON.stringify(e)).join('\n') + (events.length ? '\n' : '') : undefined;
    if (text === undefined) {
      ctx.write(`unknown --format ${format} (jsonl | sarif)\n`);
      return 2;
    }
    const out = opt('--out');
    if (out) fs.writeFileSync(out, text);
    else ctx.write(text);
    return 0;
  }
  ctx.write('usage: tug audit export [--since YYYY-MM-DD|Nd|today] [--format jsonl|sarif] [--out FILE] | tug audit verify [FILE…]\n');
  return sub ? 2 : 0;
}

registerCliCommand({ name: 'audit', description: 'security events: export (jsonl, sarif) and verify the hash chain', usage: 'export [--since 7d] [--format jsonl|sarif] [--out FILE] | verify [FILE…]', needsModel: false, run: (argv, ctx) => auditCommand(argv, ctx) });
