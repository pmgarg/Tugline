/**
 * F031 / T254: OTLP metrics, aggregated in process (cumulative temporality) and exported every
 * `telemetry.metricsIntervalMs` and at shutdown.
 *
 *   tugline.token.usage            sum   {token}  tugline.role, gen_ai.request.model, gen_ai.token.type (input|output|cached)
 *   tugline.cost                   sum   USD      tugline.role, gen_ai.request.model
 *   tugline.model.calls            sum   {call}   tugline.role, gen_ai.request.model
 *   tugline.model.latency          hist  ms       tugline.role, gen_ai.request.model
 *   tugline.tool.calls             sum   {call}   gen_ai.tool.name, tugline.tool.outcome (ok|error|refused)
 *   tugline.tool.duration          hist  ms       gen_ai.tool.name, tugline.tool.outcome
 *   tugline.permission.decisions   sum   {decision} tugline.permission.decision (allow|deny), tugline.permission.by (policy|user|approver|hook)
 *   tugline.runs                   sum   {run}    tugline.stop_reason
 *   tugline.reviews / tugline.goals  sum          tugline.review.status / tugline.goal.status
 *   tugline.telemetry.dropped      sum   {item}   tugline.telemetry.reason (queue_full|spool_full|rejected|spool_expired)
 *   tugline.telemetry.queue.depth  gauge {span}
 *
 * Attribute values go through the same redactor as span attributes (a local model's file path is a path). Each metric
 * keeps at most MAX_SERIES attribute sets; further ones are folded into one `otel.metric.overflow: true` series.
 */
import type { Attrs } from './redact.js';
import type { MetricData } from './otlp.js';

export const LATENCY_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000];
const MAX_SERIES = 500;

interface Instrument {
  name: string;
  description: string;
  unit: string;
  kind: 'sum' | 'gauge' | 'histogram';
  isInt: boolean;
  series: Map<string, { attributes: Attrs; value: number; count: number; sum: number; min: number; max: number; buckets: number[] }>;
}

export class MetricsRecorder {
  private instruments = new Map<string, Instrument>();
  readonly startMs: number;
  /** Bumped by every recording (the exporter skips an unchanged snapshot). */
  version = 0;

  constructor(private clean: (a: Record<string, unknown>) => Attrs, startMs = Date.now()) {
    this.startMs = startMs;
  }

  private inst(name: string, description: string, unit: string, kind: Instrument['kind'], isInt: boolean): Instrument {
    let i = this.instruments.get(name);
    if (!i) this.instruments.set(name, (i = { name, description, unit, kind, isInt, series: new Map() }));
    return i;
  }

  private point(i: Instrument, attrs: Record<string, unknown>) {
    let a = this.clean(attrs);
    let key = JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y)));
    if (!i.series.has(key) && i.series.size >= MAX_SERIES) {
      a = { 'otel.metric.overflow': true };
      key = '__overflow__';
    }
    let p = i.series.get(key);
    if (!p) i.series.set(key, (p = { attributes: a, value: 0, count: 0, sum: 0, min: Infinity, max: -Infinity, buckets: new Array(LATENCY_BOUNDS_MS.length + 1).fill(0) }));
    return p;
  }

  add(name: string, description: string, unit: string, value: number, attrs: Record<string, unknown>, isInt = true): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.version++;
    this.point(this.inst(name, description, unit, 'sum', isInt), attrs).value += value;
  }

  gauge(name: string, description: string, unit: string, value: number, attrs: Record<string, unknown> = {}): void {
    if (!Number.isFinite(value)) return;
    this.point(this.inst(name, description, unit, 'gauge', true), attrs).value = value;
  }

  record(name: string, description: string, unit: string, value: number, attrs: Record<string, unknown>): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.version++;
    const p = this.point(this.inst(name, description, unit, 'histogram', false), attrs);
    p.count++;
    p.sum += value;
    p.min = Math.min(p.min, value);
    p.max = Math.max(p.max, value);
    let b = LATENCY_BOUNDS_MS.findIndex((x) => value <= x);
    if (b < 0) b = LATENCY_BOUNDS_MS.length;
    p.buckets[b]!++;
  }

  // ---- the instruments Tugline records (one place, so names and units stay consistent)

  modelCall(e: { role: string; model: string; inputTokens: number; outputTokens: number; cachedTokens?: number; costUsd: number; latencyMs?: number }): void {
    const base = { 'tugline.role': e.role, 'gen_ai.request.model': e.model };
    this.add('tugline.token.usage', 'Tokens used by model calls', '{token}', e.inputTokens, { ...base, 'gen_ai.token.type': 'input' });
    this.add('tugline.token.usage', 'Tokens used by model calls', '{token}', e.outputTokens, { ...base, 'gen_ai.token.type': 'output' });
    if (e.cachedTokens) this.add('tugline.token.usage', 'Tokens used by model calls', '{token}', e.cachedTokens, { ...base, 'gen_ai.token.type': 'cached' });
    this.add('tugline.cost', 'Model cost', 'USD', e.costUsd, base, false);
    this.add('tugline.model.calls', 'Model calls', '{call}', 1, base);
    if (e.latencyMs !== undefined) this.record('tugline.model.latency', 'Model call latency', 'ms', e.latencyMs, base);
  }

  toolCall(tool: string, outcome: string, durationMs: number): void {
    const a = { 'gen_ai.tool.name': tool, 'tugline.tool.outcome': outcome };
    this.add('tugline.tool.calls', 'Tool calls', '{call}', 1, a);
    this.record('tugline.tool.duration', 'Tool call duration', 'ms', durationMs, a);
  }

  permission(decision: 'allow' | 'deny', by: string): void {
    this.add('tugline.permission.decisions', 'Permission decisions', '{decision}', 1, { 'tugline.permission.decision': decision, 'tugline.permission.by': by });
  }

  run(stopReason: string): void {
    this.add('tugline.runs', 'Agent runs', '{run}', 1, { 'tugline.stop_reason': stopReason });
  }

  review(status: string): void {
    this.add('tugline.reviews', 'Independent reviews', '{review}', 1, { 'tugline.review.status': status });
  }

  goal(status: string): void {
    this.add('tugline.goals', 'Goals', '{goal}', 1, { 'tugline.goal.status': status });
  }

  dropped(reason: string, n = 1): void {
    this.add('tugline.telemetry.dropped', 'Telemetry items dropped before export', '{item}', n, { 'tugline.telemetry.reason': reason });
  }

  queueDepth(n: number): void {
    this.gauge('tugline.telemetry.queue.depth', 'Spans waiting for export', '{span}', n);
  }

  /** Nothing recorded yet (no export needed). */
  get empty(): boolean {
    return ![...this.instruments.values()].some((i) => i.kind !== 'gauge' && i.series.size);
  }

  snapshot(): MetricData[] {
    const out: MetricData[] = [];
    for (const i of this.instruments.values()) {
      if (!i.series.size) continue;
      const head = { name: i.name, description: i.description, unit: i.unit };
      if (i.kind === 'histogram') out.push({ ...head, kind: 'histogram', bounds: LATENCY_BOUNDS_MS, points: [...i.series.values()].map((p) => ({ attributes: p.attributes, count: p.count, sum: p.sum, min: p.min, max: p.max, bucketCounts: [...p.buckets] })) });
      else if (i.kind === 'gauge') out.push({ ...head, kind: 'gauge', isInt: i.isInt, points: [...i.series.values()].map((p) => ({ attributes: p.attributes, value: p.value })) });
      else out.push({ ...head, kind: 'sum', monotonic: true, isInt: i.isInt, points: [...i.series.values()].map((p) => ({ attributes: p.attributes, value: p.value })) });
    }
    return out;
  }
}
