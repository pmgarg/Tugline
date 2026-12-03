/**
 * F031 (N50): redaction of everything telemetry exports, applied BEFORE a span or data point is queued, so the
 * in-memory queue, the on-disk spool and the collector only ever see redacted data.
 *
 *   1. allow-list: only known attribute keys pass (TELEMETRY_ATTRIBUTES, or `redaction.allowAttributes`);
 *   2. content: prompts, model output, tool arguments/results (CONTENT_ATTRIBUTES) pass only with includeContent;
 *   3. secrets: the shared detector (util/text.ts redactSecrets + the process's known secret values + the telemetry
 *      header values) on every string;
 *   4. paths: the workspace becomes `<workspace>`, the home directory `~`; with hashPaths every remaining path-like
 *      token becomes `<path:hash>` (HMAC with a per-install salt, so a hash cannot be looked up in a table);
 *   5. caps: each string at most maxAttributeLength characters, at most maxAttributesPerSpan attributes and
 *      maxEventsPerSpan events per span (the rest counted in droppedAttributesCount / droppedEventsCount).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactSecrets } from '../util/text.js';
import { knownSecretValues } from '../tools/shell.js';

export type AttrValue = string | number | boolean | (string | number | boolean)[];
export type Attrs = Record<string, AttrValue>;

/** Attributes that carry content (user text, model text, tool data): exported only with includeContent. */
export const CONTENT_ATTRIBUTES: readonly string[] = ['tugline.prompt', 'tugline.final_text', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'tugline.goal.condition'];

/** Every attribute key Tugline's telemetry emits that is not content (the default allow-list). */
export const TELEMETRY_ATTRIBUTES: readonly string[] = [
  // resource
  'service.name', 'service.version', 'service.instance.id', 'telemetry.sdk.name', 'telemetry.sdk.language', 'telemetry.sdk.version', 'os.type', 'process.runtime.name', 'process.runtime.version', 'host.name', 'host.id', 'host.arch',
  // session / run / turn
  'gen_ai.operation.name', 'gen_ai.agent.name', 'gen_ai.request.model', 'gen_ai.response.model', 'gen_ai.conversation.id', 'gen_ai.provider.name', 'server.address',
  'tugline.run.id', 'tugline.depth', 'tugline.permission_mode', 'tugline.stop_reason', 'tugline.turn', 'tugline.session.runs', 'tugline.completion',
  // model calls
  'gen_ai.usage.input_tokens', 'gen_ai.usage.output_tokens', 'gen_ai.usage.cache_read.input_tokens', 'tugline.cost_usd', 'tugline.role', 'tugline.latency_ms', 'tugline.usage.estimated',
  // tool calls and permission decisions
  'gen_ai.tool.name', 'gen_ai.tool.call.id', 'tugline.tool.outcome', 'tugline.tool.duration_ms', 'tugline.permission.decision', 'tugline.permission.by',
  // compaction, safety events (N23)
  'tugline.compaction.before_tokens', 'tugline.compaction.after_tokens', 'tugline.compaction.strategy',
  'tugline.safety.type', 'tugline.safety.category', 'tugline.safety.decision', 'tugline.safety.by', 'tugline.safety.tainted',
  // reviewer (F007-F011), goal and verifier (N35 / F029)
  'tugline.review.round', 'tugline.review.max_rounds', 'tugline.review.files', 'tugline.review.verdict', 'tugline.review.issues', 'tugline.review.status', 'tugline.review.addressed',
  'tugline.goal.iteration', 'tugline.goal.status', 'tugline.goal.label', 'tugline.goal.judged', 'tugline.goal.claims', 'tugline.goal.citations', 'tugline.goal.dropped', 'tugline.goal.check',
  // metric data points
  'gen_ai.token.type', 'tugline.telemetry.reason', 'otel.metric.overflow',
];

export interface RedactorOptions {
  includeContent: boolean;
  allowAttributes?: string[];
  hashPaths: boolean;
  maxAttributeLength: number;
  maxAttributesPerSpan: number;
  maxEventsPerSpan: number;
  /** The user's home directory (default os.homedir()). */
  home?: string;
  /** Tugline's home (~/.tugline), where the path-hash salt lives. */
  tuglineHome?: string;
  /** Secret values to remove wherever they appear (telemetry header values). */
  extraSecrets?: string[];
}

const SEGMENT = String.raw`[^\s/\\'"\x60<>|;,()\[\]{}]+`;
/** What may follow a replaced root: the end, a separator, whitespace or punctuation (so /home/al never matches /home/alice). */
const ROOT_END = String.raw`(?=$|[/\\\s'"\x60:;,)\]}>])`;
const PATH_TOKEN = new RegExp(String.raw`(?:~|<workspace>)(?:[/\\]${SEGMENT})+|(?<![\w.:~>-])(?:[A-Za-z]:)?(?:[/\\]${SEGMENT}){2,}`, 'g');

export class Redactor {
  readonly opts: RedactorOptions;
  private allowExact = new Set<string>();
  private allowPrefix: string[] = [];
  private content = new Set(CONTENT_ATTRIBUTES);
  private salt?: Buffer;
  private home: string;
  /** Attributes dropped because they were not on the allow-list or were content (for status / tests). */
  droppedByAllowList = 0;

  constructor(opts: RedactorOptions) {
    this.opts = opts;
    for (const k of opts.allowAttributes ?? [...TELEMETRY_ATTRIBUTES, ...CONTENT_ATTRIBUTES]) {
      if (k.endsWith('*')) this.allowPrefix.push(k.slice(0, -1));
      else this.allowExact.add(k);
    }
    this.home = opts.home ?? os.homedir();
  }

  /** May this key be exported at all? */
  allowed(key: string): boolean {
    if (this.content.has(key) && !this.opts.includeContent) return false;
    return this.allowExact.has(key) || this.allowPrefix.some((p) => key.startsWith(p));
  }

  private pathSalt(): Buffer {
    if (this.salt) return this.salt;
    const dir = path.join(this.opts.tuglineHome ?? path.join(this.home, '.tugline'), 'telemetry');
    const file = path.join(dir, 'path-salt');
    try {
      this.salt = fs.readFileSync(file);
      if (this.salt.length >= 16) return this.salt;
    } catch {
      /* made below */
    }
    this.salt = crypto.randomBytes(32);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, this.salt, { mode: 0o600, flag: 'wx' });
    } catch {
      // another process made it first: use theirs (a fresh in-memory salt otherwise; hashes then differ per process)
      try {
        const theirs = fs.readFileSync(file);
        if (theirs.length >= 16) this.salt = theirs;
      } catch {
        /* keep the in-memory salt */
      }
    }
    return this.salt;
  }

  private real = new Map<string, string | undefined>();
  private realpath(p: string): string | undefined {
    if (!this.real.has(p)) {
      let r: string | undefined;
      try {
        r = fs.realpathSync(p);
      } catch {
        r = undefined;
      }
      if (this.real.size > 256) this.real.clear();
      this.real.set(p, r);
    }
    return this.real.get(p);
  }

  /** Secrets, then paths, then the length cap. */
  string(s: string, workspace?: string): string {
    let out = redactSecrets(s, [...knownSecretValues(), ...(this.opts.extraSecrets ?? [])]);
    out = this.paths(out, workspace);
    const max = this.opts.maxAttributeLength;
    if (out.length > max) {
      const marker = `…[truncated ${out.length - max}]`;
      out = out.slice(0, Math.max(0, max - marker.length)) + marker;
    }
    return out;
  }

  /** Workspace → `<workspace>`, home → `~` (longest first), then optional hashing of path-like tokens. */
  paths(s: string, workspace?: string): string {
    const roots: [string, string][] = [];
    const add = (p: string | undefined, label: string) => {
      if (!p) return;
      const variants = new Set([p, p.replace(/[/\\]+$/, '')]);
      const real = this.realpath(p);
      if (real) variants.add(real);
      for (const v of variants) if (v && v.length > 1 && v !== '/' && !/^[A-Za-z]:\\?$/.test(v)) roots.push([v, label]);
    };
    add(workspace, '<workspace>');
    add(this.home, '~');
    roots.sort((a, b) => b[0].length - a[0].length);
    let out = s;
    for (const [root, label] of roots) {
      if (!out.includes(root)) continue;
      // only whole path prefixes: /home/al must not turn /home/alice into ~ice
      out = out.replace(new RegExp(escapeRe(root) + ROOT_END, 'g'), label);
    }
    if (this.opts.hashPaths) {
      out = out.replace(PATH_TOKEN, (tok) => `<path:${crypto.createHmac('sha256', this.pathSalt()).update(tok).digest('hex').slice(0, 12)}>`);
    }
    return out;
  }

  value(v: unknown, workspace?: string): AttrValue | undefined {
    if (typeof v === 'string') return this.string(v, workspace);
    if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'bigint') return Number(v);
    if (Array.isArray(v)) {
      const out: (string | number | boolean)[] = [];
      for (const x of v.slice(0, 64)) {
        const r = typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean' ? this.value(x, workspace) : x === null || x === undefined ? undefined : this.string(safeJson(x), workspace);
        if (r !== undefined && !Array.isArray(r)) out.push(r);
      }
      return out;
    }
    if (v === null || v === undefined) return undefined;
    return this.string(safeJson(v), workspace);
  }

  /**
   * One attribute set: allow-list, content gate, value redaction and the count cap. `already` is how many
   * attributes the span holds before these (setAttribute after startSpan).
   */
  attributes(attrs: Record<string, unknown> | undefined, workspace?: string, already = 0): { attrs: Attrs; dropped: number } {
    const out: Attrs = {};
    let dropped = 0;
    let n = already;
    for (const [k, v] of Object.entries(attrs ?? {})) {
      if (!this.allowed(k)) {
        if (v !== undefined) (dropped++, this.droppedByAllowList++);
        continue;
      }
      const r = this.value(v, workspace);
      if (r === undefined) continue;
      if (n >= this.opts.maxAttributesPerSpan) {
        dropped++;
        continue;
      }
      out[k] = r;
      n++;
    }
    return { attrs: out, dropped };
  }
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}
