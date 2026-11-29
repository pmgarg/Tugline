/**
 * OpenTelemetry traces and metrics (SPEC H4; EAG S15 "every call becomes a span"; v1.8 F031 / N50 org export).
 *
 *   session                          one per top-level agent session (gen_ai.conversation.id)
 *   ├── goal                         a /goal loop: iterations and the verifier's verdicts as events
 *   │   └── run …                    the goal's runs, and the verifier's child run
 *   └── run (invoke_agent)
 *       ├── turn
 *       │   ├── llm.call (chat)          gen_ai.request.model, gen_ai.usage.*, tugline.cost_usd, tugline.role, latency
 *       │   └── tool.call (execute_tool) gen_ai.tool.name, outcome, duration, permission decision and who made it
 *       │       └── run (subagent)       a `task` tool's child agent nests under its tool span
 *       └── review                    the independent reviewer (F007-F011): rounds and verdicts as events
 *
 * - Off by default. On when `telemetry.enabled` is true, or when an OTLP endpoint is set in the environment
 *   (OTEL_EXPORTER_OTLP_ENDPOINT / OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) and `telemetry.enabled` is not false. The
 *   managed policy can force it on or off and lock the settings (settings.ts). A project config never can.
 * - Export is built in (F031): spans and metrics are encoded as OTLP/HTTP JSON and sent by exporter.ts (batching,
 *   retry, bounded queue, spool, retention). No runtime dependency. An embedding app (or a test) can supply its own
 *   OpenTelemetry tracer provider with setTelemetryProvider; then @opentelemetry/api is imported lazily and spans go
 *   to that provider instead (no metrics).
 * - Redaction (redact.ts) applies to every attribute before a span is queued: allow-listed keys only, content
 *   (prompts, final text, tool arguments and results, the goal text) only with `telemetry.includeContent`, secrets
 *   and home/workspace paths replaced, per-attribute and per-span caps. The same applies to an injected provider.
 * - Costs come from the same `usage` events the C7 ledger records, at every depth, so the span cost sum equals the
 *   ledger cost for a run. Classifier approver calls are written straight to the ledger, so they are back-filled
 *   as llm.call spans from the ledger at run end.
 * - Metric attributes stay low-cardinality (role, model, tool, outcome, decision); ids live on spans only.
 */
import type { HarnessConfig } from '../config.js';
import { registerAgentExtension, type AgentApi } from '../agent/extensions.js';
import type { AgentEvent } from '../types.js';
import { localDate, readLedger, rootSession } from '../permissions/limits.js';
import { TUGLINE_VERSION } from '../policy/managed.js';
import { resolveTelemetry, type ResolvedTelemetry, type TelemetryInput } from './settings.js';
import { Redactor } from './redact.js';
import { nativeApi, nativeTracer, type SpanFilter } from './otlp.js';
import { TelemetryExporter } from './exporter.js';

/** v1.2 name of the user-facing settings (kept for embedders). */
export type TelemetryConfig = TelemetryInput;
export const DEFAULT_TELEMETRY = { serviceName: 'tugline', includeContent: false } as const;

declare module '../config.js' {
  interface HarnessConfigExtensions {
    /** SPEC H4 (WS8), F031: user or managed scope only (config.ts clampTelemetryLayer drops it from project layers). */
    telemetry?: TelemetryInput;
  }
}

/** The effective settings (managed policy, user config, OTLP environment variables). */
export function telemetryConfig(cfg: HarnessConfig, env: NodeJS.ProcessEnv = process.env): ResolvedTelemetry {
  return resolveTelemetry(cfg, env, !!injected);
}

// ------------------------------------------------------------ backends

interface OtelApi {
  trace: any;
  context: any;
  SpanStatusCode: any;
  SpanKind: any;
}
interface Provider {
  getTracer(name: string, version?: string): any;
  forceFlush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

let realApi: OtelApi | undefined;
let injected: Provider | undefined;

/**
 * Use this tracer provider instead of the built-in OTLP exporter (tests use an in-memory exporter; embedding apps
 * can pass their own SDK provider). Redaction still applies to what Tugline puts on the spans.
 */
export function setTelemetryProvider(p: Provider | undefined): void {
  injected = p;
}

async function loadApi(): Promise<OtelApi> {
  if (realApi) return realApi;
  const name = '@opentelemetry/api';
  const m: any = await import(name);
  realApi = { trace: m.trace, context: m.context, SpanStatusCode: m.SpanStatusCode, SpanKind: m.SpanKind };
  return realApi;
}

interface Backend {
  api: OtelApi;
  settings: ResolvedTelemetry;
  redactor: Redactor;
  /** the built-in exporter (absent with an injected provider) */
  exporter?: TelemetryExporter;
  provider?: Provider;
  tracerFor(workspace: string): any;
}

const exporters = new Map<string, TelemetryExporter>();
let hooksInstalled = false;
const warnedOnce = new Set<string>();

function installProcessHooks(): void {
  if (hooksInstalled) return;
  hooksInstalled = true;
  // flush on exit with a short deadline (the CLI ends by letting the event loop drain)
  process.once('beforeExit', () => void shutdownTelemetry({ deadlineMs: 2_000 }));
  // a hard exit (process.exit, Ctrl+C twice): no time to send, so queued spans go to the spool synchronously
  process.on('exit', () => {
    for (const e of exporters.values()) {
      try {
        e.spoolSync();
        e.writeState();
      } catch {
        /* nothing more can be done at exit */
      }
    }
  });
}

function exporterFor(t: ResolvedTelemetry, cfg: HarnessConfig): TelemetryExporter {
  const key = JSON.stringify([cfg.homeDir, t.url, t.metricsUrl, t.headerValues, t.includeContent, t.redaction, t.batch, t.retry, t.queue, t.spool, t.traces, t.metrics, t.allowPrivateNetwork, t.timeoutMs, t.metricsIntervalMs, t.serviceName]);
  let e = exporters.get(key);
  if (!e) {
    e = new TelemetryExporter({ settings: t, homeDir: cfg.homeDir, webCfg: { web: cfg.web as { proxyBlocksPrivate?: boolean }, sandbox: cfg.sandbox } });
    exporters.set(key, e);
    installProcessHooks();
  }
  return e;
}

function redactorFor(t: ResolvedTelemetry, cfg: HarnessConfig): Redactor {
  const r = t.redaction;
  return new Redactor({ includeContent: t.includeContent, allowAttributes: r.allowAttributes, hashPaths: r.hashPaths, maxAttributeLength: r.maxAttributeLength, maxAttributesPerSpan: r.maxAttributesPerSpan, maxEventsPerSpan: r.maxEventsPerSpan, tuglineHome: cfg.homeDir, extraSecrets: Object.values(t.headerValues) });
}

function warnOnce(a: AgentApi, key: string, msg: string): void {
  if (warnedOnce.has(key)) return;
  warnedOnce.add(key);
  a.notice('warn', msg);
}

async function backendFor(a: AgentApi): Promise<Backend | undefined> {
  const t = telemetryConfig(a.config);
  if (!t.active) return undefined;
  if (t.notes.length) warnOnce(a, `notes:${t.notes.join('|')}`, `telemetry: ${t.notes.join('; ')}`);
  if (injected) {
    try {
      const api = await loadApi();
      const redactor = redactorFor(t, a.config);
      const tracer = injected.getTracer('tugline', TUGLINE_VERSION);
      return { api, settings: t, redactor, provider: injected, tracerFor: () => tracer };
    } catch (e) {
      warnOnce(a, 'api', `telemetry: a tracer provider was supplied but @opentelemetry/api could not be loaded (${(e as Error).message})`);
      return undefined;
    }
  }
  if (!t.url) {
    warnOnce(a, `endpoint:${t.endpointError ?? 'none'}`, t.endpointError ? `telemetry is on but its endpoint was refused: ${t.endpointError}. Nothing is exported.` : 'telemetry is on but no collector endpoint is set (telemetry.endpoint or OTEL_EXPORTER_OTLP_ENDPOINT). Nothing is exported.');
    return undefined;
  }
  const exporter = exporterFor(t, a.config);
  const filterFor = (workspace: string): SpanFilter => ({ attrs: (x, already) => exporter.redactor.attributes(x, workspace, already), text: (s) => exporter.redactor.string(s, workspace) });
  return {
    api: nativeApi(),
    settings: t,
    redactor: exporter.redactor,
    exporter,
    tracerFor: (ws) => nativeTracer((s) => exporter.addSpan(s), filterFor(ws), t.redaction.maxEventsPerSpan),
  };
}

// ------------------------------------------------------------ per-agent state

interface OpenTool {
  span: any;
  name: string;
  start: number;
  refused?: boolean;
  /** v1.8 F031: who decided this call's permission */
  perm?: { decision: 'allow' | 'deny'; by: string };
  /** a `task` tool span already given to a child run */
  claimed?: boolean;
}

interface SessionState {
  b: Backend;
  tracer: any;
  workspace: string;
  span?: any;
  ctx?: any;
  goal?: { span: any; ctx: any };
  runs: number;
  costUsd: number;
  inTok: number;
  outTok: number;
}

interface RunState {
  sess: SessionState;
  run?: any;
  runCtx?: any;
  runId?: string;
  turn?: any;
  turnCtx?: any;
  review?: any;
  tools: Map<string, OpenTool>;
  /** the last classifier / auto-mode verdict (approval_auto), for the permission event that follows it */
  lastAuto?: { tool: string; decision: string; by: string };
  costUsd: number;
  inTok: number;
  outTok: number;
}

const sessions = new WeakMap<object, SessionState>();
/** Top-level sessions with an open span (ended by shutdownTelemetry when the agent is never disposed). */
const openSessions = new Set<SessionState>();
/** Top-level session id → state: a child whose parent has no run open (the goal verifier) nests under the goal/session. */
const sessionsById = new Map<string, SessionState>();
const states = new WeakMap<object, RunState>();
const bySession = new Map<string, RunState>();
const pendingStarts = new WeakMap<object, { at: number; prompt: string; model: string; runId: string }>();
const pendingGoals = new WeakMap<object, { at: number; condition: string }>();

const host = (u: string) => {
  try {
    return new URL(u).hostname;
  } catch {
    return undefined;
  }
};
/**
 * T215: the GenAI `gen_ai.provider.name` of the endpoint. Known hosts get their semantic-convention value; every
 * other endpoint speaks the OpenAI-compatible wire protocol (the only one Tugline sends), so it is "openai", with
 * "ollama" for the usual local Ollama port.
 */
export function providerName(baseUrl: string): string {
  let h = '';
  let port = '';
  try {
    const u = new URL(baseUrl);
    h = u.hostname.toLowerCase();
    port = u.port;
  } catch {
    return 'openai';
  }
  if (/(^|\.)anthropic\.com$/.test(h)) return 'anthropic';
  if (/(^|\.)openai\.azure\.com$|(^|\.)cognitiveservices\.azure\.com$/.test(h)) return 'azure.ai.openai';
  if (/generativelanguage\.googleapis\.com$/.test(h)) return 'gcp.gemini';
  if (/aiplatform\.googleapis\.com$/.test(h)) return 'gcp.vertex_ai';
  if (/bedrock.*\.amazonaws\.com$/.test(h)) return 'aws.bedrock';
  if (/(^|\.)mistral\.ai$/.test(h)) return 'mistral_ai';
  if (/(^|\.)groq\.com$/.test(h)) return 'groq';
  if (/(^|\.)deepseek\.com$/.test(h)) return 'deepseek';
  if (/(^|\.)x\.ai$/.test(h)) return 'x_ai';
  if (/(^|\.)cohere\.(com|ai)$/.test(h)) return 'cohere';
  if (/(^|\.)perplexity\.ai$/.test(h)) return 'perplexity';
  if (port === '11434') return 'ollama';
  return 'openai';
}

/** Content for a span (only reached with includeContent); the redactor caps and scrubs it. */
const content = (s: unknown): string => (typeof s === 'string' ? s : (JSON.stringify(s) ?? ''));

// ---- attribute writes: an injected SDK provider gets redacted values here; NativeSpan redacts on its own

function clean(sess: SessionState, attrs: Record<string, unknown>): Record<string, unknown> {
  return sess.b.exporter ? attrs : sess.b.redactor.attributes(attrs, sess.workspace).attrs;
}
function startSpan(sess: SessionState, name: string, opts: { kind?: number; attributes?: Record<string, unknown>; startTime?: number }, ctx: any): any {
  return sess.tracer.startSpan(name, { ...opts, attributes: clean(sess, opts.attributes ?? {}) }, ctx);
}
function setAttrs(sess: SessionState, span: any, attrs: Record<string, unknown>): void {
  for (const [k, v] of Object.entries(clean(sess, attrs))) if (v !== undefined) span.setAttribute(k, v);
}
function addEvent(sess: SessionState, span: any, name: string, attrs: Record<string, unknown>): void {
  span.addEvent(name, clean(sess, attrs));
}
function setError(sess: SessionState, span: any, message: string): void {
  span.setStatus({ code: sess.b.api.SpanStatusCode.ERROR, message: sess.b.exporter ? message : sess.b.redactor.string(message, sess.workspace) });
}

function parentSessionOf(id: string): string | undefined {
  const m = id.match(/^(.*)-sub(?:-\d+)?$/);
  return m ? m[1] : undefined;
}

/**
 * A child run nests under the parent's oldest unclaimed `task` tool span (parallel children each take one), else its
 * turn or run; a child of a session with no run open (the goal verifier between runs) under the goal or session.
 */
function parentContextFor(a: AgentApi): any {
  const ps = parentSessionOf(a.sessionId);
  if (!ps) return undefined;
  const p = bySession.get(ps);
  if (p?.run) {
    const task = [...p.tools.values()].find((t) => t.name === 'task' && !t.claimed);
    if (task) {
      task.claimed = true;
      return p.sess.b.api.trace.setSpan(p.sess.b.api.context.active(), task.span);
    }
    return p.turnCtx ?? p.runCtx;
  }
  const s = sessionsById.get(ps);
  return s?.goal?.ctx ?? s?.ctx;
}

function endTurn(st: RunState, at = Date.now()): void {
  st.turn?.end(at);
  st.turn = undefined;
  st.turnCtx = undefined;
}

const metricsOf = (sess: SessionState | undefined) => (sess?.b.exporter && sess.b.settings.metrics ? sess.b.exporter.metrics : undefined);

function permissionBy(st: RunState, tool: string, e: Extract<AgentEvent, { type: 'permission' }>): { decision: 'allow' | 'deny'; by: string } {
  if (e.auto) return { decision: e.answer.decision, by: 'approver' };
  const auto = st.lastAuto && st.lastAuto.tool === tool ? st.lastAuto : undefined;
  st.lastAuto = undefined;
  if (e.answer.decision === 'deny' && auto?.decision === 'deny') return { decision: 'deny', by: 'approver' };
  return { decision: e.answer.decision, by: 'user' };
}

function onGoal(a: AgentApi, e: Extract<AgentEvent, { type: 'goal' }>): void {
  const sess = sessions.get(a.agent as object);
  if (e.phase === 'start') {
    if (!sess) pendingGoals.set(a.agent as object, { at: Date.now(), condition: e.condition });
    else openGoal(sess, Date.now(), e.condition);
    return;
  }
  if (!sess?.goal) {
    if (e.phase === 'end') {
      pendingGoals.delete(a.agent as object);
      if (e.status) metricsOf(sess)?.goal(e.status);
    }
    return;
  }
  const g = sess.goal;
  const fields = { 'tugline.goal.iteration': e.iteration, 'tugline.goal.status': e.status, 'tugline.goal.label': e.label, 'tugline.goal.judged': e.judged, 'tugline.goal.claims': e.claims, 'tugline.goal.citations': e.citations?.length, 'tugline.goal.dropped': e.dropped?.length };
  const defined = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
  if (e.phase === 'iteration') addEvent(sess, g.span, 'goal.iteration', defined);
  else if (e.phase === 'verdict') addEvent(sess, g.span, 'goal.verdict', defined);
  else if (e.phase === 'end') {
    setAttrs(sess, g.span, defined);
    if (e.status && !['met', 'judged_met'].includes(e.status)) setError(sess, g.span, e.status);
    g.span.end();
    sess.goal = undefined;
    if (e.status) metricsOf(sess)?.goal(e.status);
  }
}

function openGoal(sess: SessionState, at: number, condition: string): void {
  if (sess.goal) return;
  const attrs: Record<string, unknown> = {};
  if (sess.b.settings.includeContent) attrs['tugline.goal.condition'] = content(condition);
  const span = startSpan(sess, 'goal', { attributes: attrs, startTime: at }, sess.ctx ?? sess.b.api.context.active());
  sess.goal = { span, ctx: sess.b.api.trace.setSpan(sess.ctx ?? sess.b.api.context.active(), span) };
}

function onEvent(a: AgentApi, e: AgentEvent): void {
  if (e.type === 'run_start') {
    // The run span is created in onRunStart (after the session and backend exist); remember when it began.
    pendingStarts.set(a.agent as object, { at: Date.now(), prompt: e.prompt, model: e.model, runId: e.runId });
    return;
  }
  if (e.type === 'goal') return onGoal(a, e);
  const st = states.get(a.agent as object);
  const sess = st?.sess ?? sessions.get(a.agent as object);
  const m = metricsOf(sess);
  if (e.type === 'permission' && (!st || !st.tools.has(e.request.id))) {
    // a permission outside a tool call (the verification command): counted, no span
    if (m && st) {
      const p = permissionBy(st, e.request.tool, e);
      m.permission(p.decision, p.by);
    }
    return;
  }
  if (!st || !st.run || !sess) return;
  const ctxOf = () => st.turnCtx ?? st.runCtx;
  switch (e.type) {
    case 'turn_start': {
      endTurn(st);
      st.turn = startSpan(sess, 'turn', { attributes: { 'tugline.turn': e.turn } }, st.runCtx);
      st.turnCtx = sess.b.api.trace.setSpan(st.runCtx, st.turn);
      return;
    }
    case 'usage': {
      const end = Date.now();
      const role = e.role ?? 'main';
      const attrs: Record<string, unknown> = {
        'gen_ai.operation.name': 'chat',
        'gen_ai.provider.name': providerName(a.llm.profile.baseUrl),
        'gen_ai.request.model': a.llm.profile.model,
        'gen_ai.response.model': e.model,
        'gen_ai.usage.input_tokens': e.usage.promptTokens,
        'gen_ai.usage.output_tokens': e.usage.completionTokens,
        'tugline.cost_usd': e.costUsd,
        'tugline.role': role,
        'tugline.latency_ms': e.latencyMs,
      };
      if (e.usage.estimated) attrs['tugline.usage.estimated'] = true;
      if (e.usage.cachedTokens) attrs['gen_ai.usage.cache_read.input_tokens'] = e.usage.cachedTokens;
      const h = host(a.llm.profile.baseUrl);
      if (h) attrs['server.address'] = h;
      const span = startSpan(sess, 'llm.call', { kind: sess.b.api.SpanKind.CLIENT, attributes: attrs, startTime: end - Math.max(0, e.latencyMs || 0) }, ctxOf());
      span.end(end);
      st.costUsd += e.costUsd;
      st.inTok += e.usage.promptTokens;
      st.outTok += e.usage.completionTokens;
      m?.modelCall({ role, model: a.llm.profile.model, inputTokens: e.usage.promptTokens, outputTokens: e.usage.completionTokens, cachedTokens: e.usage.cachedTokens, costUsd: e.costUsd, latencyMs: e.latencyMs });
      return;
    }
    case 'tool_start': {
      const attrs: Record<string, unknown> = { 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': e.name, 'gen_ai.tool.call.id': e.id };
      if (sess.b.settings.includeContent) attrs['gen_ai.tool.call.arguments'] = content(e.args);
      st.tools.set(e.id, { span: startSpan(sess, 'tool.call', { attributes: attrs }, ctxOf()), name: e.name, start: Date.now() });
      return;
    }
    case 'approval_auto':
      st.lastAuto = { tool: e.tool, decision: e.decision, by: e.by };
      return;
    case 'permission': {
      const t = st.tools.get(e.request.id)!;
      t.perm = permissionBy(st, t.name, e);
      return;
    }
    case 'refusal': {
      const open = (e.id ? st.tools.get(e.id) : undefined) ?? [...st.tools.values()].reverse().find((t) => t.name === e.tool);
      if (open) {
        open.refused = true;
        open.perm ??= { decision: 'deny', by: /^hook:/.test(e.reason) ? 'hook' : 'policy' };
      }
      return;
    }
    case 'tool_end': {
      const t = st.tools.get(e.id);
      if (!t) return;
      st.tools.delete(e.id);
      const outcome = t.refused ? 'refused' : e.ok ? 'ok' : 'error';
      const perm = t.perm ?? (t.refused ? { decision: 'deny' as const, by: 'policy' } : { decision: 'allow' as const, by: 'policy' });
      const attrs: Record<string, unknown> = { 'tugline.tool.outcome': outcome, 'tugline.tool.duration_ms': e.durationMs, 'tugline.permission.decision': perm.decision, 'tugline.permission.by': perm.by };
      if (sess.b.settings.includeContent) attrs['gen_ai.tool.call.result'] = content(e.output);
      setAttrs(sess, t.span, attrs);
      if (outcome !== 'ok') setError(sess, t.span, outcome);
      t.span.end();
      m?.toolCall(t.name, outcome, e.durationMs);
      m?.permission(perm.decision, perm.by);
      return;
    }
    case 'review': {
      if (e.phase === 'start') {
        if (!st.review) st.review = startSpan(sess, 'review', { attributes: { 'tugline.review.round': e.round, 'tugline.review.max_rounds': e.maxRounds, 'tugline.review.files': e.files } }, ctxOf());
        else addEvent(sess, st.review, 'review.round', { 'tugline.review.round': e.round });
      } else if (e.phase === 'verdict' && st.review) {
        addEvent(sess, st.review, 'review.verdict', { 'tugline.review.round': e.round, 'tugline.review.verdict': e.verdict, 'tugline.review.issues': e.issues.length });
      } else if (e.phase === 'end') {
        const span = st.review ?? startSpan(sess, 'review', { attributes: { 'tugline.review.max_rounds': e.maxRounds } }, ctxOf());
        setAttrs(sess, span, { 'tugline.review.round': e.outcome.rounds, 'tugline.review.status': e.outcome.status, 'tugline.review.issues': e.outcome.issues.length, 'tugline.review.addressed': e.outcome.addressed });
        if (e.outcome.status === 'aborted' || e.outcome.status === 'not_run') setError(sess, span, e.outcome.status);
        span.end();
        st.review = undefined;
        m?.review(e.outcome.status);
      }
      return;
    }
    case 'compaction':
      addEvent(sess, st.run, 'compaction', { 'tugline.compaction.before_tokens': e.beforeTokens, 'tugline.compaction.after_tokens': e.afterTokens, 'tugline.compaction.strategy': e.strategy });
      return;
    default:
      return;
  }
}

async function onSessionStart(a: AgentApi): Promise<void> {
  if (sessions.has(a.agent as object)) return;
  const b = await backendFor(a);
  if (!b) return;
  const sess: SessionState = { b, tracer: b.tracerFor(a.workspace), workspace: a.workspace, runs: 0, costUsd: 0, inTok: 0, outTok: 0 };
  if (a.depth === 0) {
    sess.span = startSpan(sess, 'session', { attributes: { 'gen_ai.operation.name': 'invoke_agent', 'gen_ai.agent.name': 'tugline', 'gen_ai.conversation.id': a.sessionId, 'gen_ai.request.model': a.llm.profile.model, 'tugline.permission_mode': a.mode } }, b.api.context.active());
    sess.ctx = b.api.trace.setSpan(b.api.context.active(), sess.span);
    openSessions.add(sess);
    sessionsById.set(a.sessionId, sess);
  }
  sessions.set(a.agent as object, sess);
  const g = pendingGoals.get(a.agent as object);
  if (g) {
    pendingGoals.delete(a.agent as object);
    openGoal(sess, g.at, g.condition);
  }
}

async function onRunStart(a: AgentApi): Promise<void> {
  if (!sessions.has(a.agent as object)) await onSessionStart(a);
  const sess = sessions.get(a.agent as object);
  if (!sess) return;
  const api = sess.b.api;
  const start = pendingStarts.get(a.agent as object) ?? { at: Date.now(), prompt: '', model: a.llm.profile.model, runId: a.runId ?? '' };
  const attrs: Record<string, unknown> = {
    'gen_ai.operation.name': 'invoke_agent',
    'gen_ai.agent.name': a.depth === 0 ? 'tugline' : `tugline.subagent`,
    'gen_ai.request.model': start.model,
    'gen_ai.conversation.id': a.sessionId,
    'tugline.run.id': start.runId,
    'tugline.depth': a.depth,
    'tugline.permission_mode': a.mode,
  };
  if (sess.b.settings.includeContent) attrs['tugline.prompt'] = content(start.prompt);
  const parent = a.depth > 0 ? parentContextFor(a) : (sess.goal?.ctx ?? sess.ctx);
  const run = startSpan(sess, 'run', { attributes: attrs, startTime: start.at }, parent ?? api.context.active());
  const st: RunState = { sess, run, runCtx: api.trace.setSpan(parent ?? api.context.active(), run), runId: start.runId, tools: new Map(), costUsd: 0, inTok: 0, outTok: 0 };
  states.set(a.agent as object, st);
  bySession.set(a.sessionId, st);
}

async function onRunEnd(a: AgentApi, info: { runId: string; stopReason: string; finalText: string }): Promise<void> {
  const st = states.get(a.agent as object);
  if (!st || !st.run) return;
  const sess = st.sess;
  const api = sess.b.api;
  const m = metricsOf(sess);
  // Approver (C3) calls go straight to the ledger, not through usage events: back-fill them.
  try {
    for (const l of readLedger(a.config.homeDir, localDate())) {
      if (l.kind !== 'approver' || l.run !== info.runId || l.session !== rootSession(a.sessionId) || l.depth !== a.depth) continue;
      const at = new Date(l.ts).getTime();
      startSpan(sess, 'llm.call', { kind: api.SpanKind.CLIENT, startTime: at, attributes: { 'gen_ai.operation.name': 'chat', 'gen_ai.provider.name': providerName(a.llm.profile.baseUrl), 'gen_ai.request.model': l.model, 'gen_ai.usage.input_tokens': l.promptTokens, 'gen_ai.usage.output_tokens': l.completionTokens, 'tugline.cost_usd': l.costUsd, 'tugline.role': 'approver' } }, st.runCtx).end(at);
      st.costUsd += l.costUsd;
      m?.modelCall({ role: 'approver', model: l.model, inputTokens: l.promptTokens, outputTokens: l.completionTokens, costUsd: l.costUsd });
    }
  } catch {
    /* telemetry never breaks a run */
  }
  for (const t of st.tools.values()) t.span.end();
  st.tools.clear();
  st.review?.end();
  st.review = undefined;
  endTurn(st);
  const attrs: Record<string, unknown> = { 'tugline.stop_reason': info.stopReason, 'gen_ai.usage.input_tokens': st.inTok, 'gen_ai.usage.output_tokens': st.outTok, 'tugline.cost_usd': st.costUsd };
  if (sess.b.settings.includeContent) attrs['tugline.final_text'] = content(info.finalText);
  setAttrs(sess, st.run, attrs);
  if (info.stopReason !== 'end_turn') setError(sess, st.run, info.stopReason);
  st.run.end();
  st.run = undefined;
  bySession.delete(a.sessionId);
  sess.runs++;
  sess.costUsd += st.costUsd;
  sess.inTok += st.inTok;
  sess.outTok += st.outTok;
  m?.run(info.stopReason);
  // never wait for the network here: a flush is started and the run returns
  if (a.depth === 0) {
    if (sess.b.exporter) sess.b.exporter.kick();
    else void sess.b.provider?.forceFlush?.().catch(() => undefined);
  }
}

function endSession(sess: SessionState, reason?: string): void {
  if (!sess.span) return;
  if (sess.goal) {
    sess.goal.span.end();
    sess.goal = undefined;
  }
  setAttrs(sess, sess.span, { 'tugline.session.runs': sess.runs, 'gen_ai.usage.input_tokens': sess.inTok, 'gen_ai.usage.output_tokens': sess.outTok, 'tugline.cost_usd': sess.costUsd, ...(reason ? { 'tugline.stop_reason': reason } : {}) });
  sess.span.end();
  sess.span = undefined;
  openSessions.delete(sess);
  for (const [id, s] of sessionsById) if (s === sess) sessionsById.delete(id);
  sess.b.exporter?.kick();
}

function onSessionEnd(a: AgentApi): void {
  const sess = sessions.get(a.agent as object);
  if (sess) endSession(sess);
}

/**
 * Flush and stop every exporter this process built (CLI exit, VS Code deactivate, tests), within `deadlineMs`;
 * what could not be sent in time is spooled for the next start. Open sessions are ended first.
 */
export async function shutdownTelemetry(o: { deadlineMs?: number } = {}): Promise<void> {
  for (const s of [...openSessions]) {
    try {
      endSession(s, 'shutdown');
    } catch {
      /* keep going */
    }
  }
  const all = [...exporters.values()];
  exporters.clear();
  await Promise.all(all.map((e) => e.shutdown(o.deadlineMs ?? 2_000).catch(() => undefined)));
}

/** The exporters of this process (tug telemetry status in the same process, tests). */
export function activeExporters(): TelemetryExporter[] {
  return [...exporters.values()];
}

/**
 * N23 (WS3): add a named event (e.g. `oh.safety_event`) to the innermost open span of this agent: the open tool span,
 * else the turn, else the run, else the session. Attributes must be content-free. False when tracing is off.
 */
export function addTelemetryEvent(a: AgentApi, name: string, attributes: Record<string, string | number | boolean>): boolean {
  const st = states.get(a.agent as object);
  const sess = st?.sess ?? sessions.get(a.agent as object);
  const span = st?.run ? ([...st.tools.values()].at(-1)?.span ?? st.turn ?? st.run) : sess?.span;
  if (!span || !sess) return false;
  try {
    addEvent(sess, span, name, attributes);
    return true;
  } catch {
    return false;
  }
}

registerAgentExtension({
  id: 'ws8-telemetry',
  // No `depths`: subagents trace their own runs, nested under the parent's task span.
  onEvent(a, e) {
    try {
      onEvent(a, e);
    } catch {
      /* observers never break the loop */
    }
  },
  async onSessionStart(a) {
    try {
      await onSessionStart(a);
    } catch {
      /* telemetry never breaks a session */
    }
  },
  onSessionEnd(a) {
    try {
      onSessionEnd(a);
    } catch {
      /* never breaks dispose */
    }
  },
  onRunStart,
  onRunEnd,
});
