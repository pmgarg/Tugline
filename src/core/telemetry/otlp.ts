/**
 * F031 (N50): OTLP/HTTP JSON encoding (opentelemetry-proto, JSON mapping): `ExportTraceServiceRequest` for
 * POST /v1/traces and `ExportMetricsServiceRequest` for POST /v1/metrics. Hand-written (no runtime dependency):
 * lowerCamelCase keys, trace and span ids as hex (not base64, per the OTLP JSON rules), 64-bit integers and
 * nanosecond timestamps as decimal strings, enums as numbers.
 *
 * Also the built-in tracer (`nativeApi`): a minimal stand-in for @opentelemetry/api with the calls otel.ts makes
 * (startSpan with a parent context, setAttribute, addEvent, setStatus, end). Finished spans go to a sink as plain
 * records, which the exporter redacts and queues.
 */
import crypto from 'node:crypto';
import type { AttrValue, Attrs } from './redact.js';

export const SPAN_KIND = { INTERNAL: 1, SERVER: 2, CLIENT: 3 } as const;
export const STATUS_CODE = { UNSET: 0, OK: 1, ERROR: 2 } as const;

export interface SpanEventRecord {
  timeUnixNano: string;
  name: string;
  attributes: Attrs;
  droppedAttributesCount: number;
}

/** A finished span, as queued and spooled (JSON-safe). */
export interface SpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Attrs;
  droppedAttributesCount: number;
  events: SpanEventRecord[];
  droppedEventsCount: number;
  status: { code: number; message?: string };
  /** Not exported: the workspace whose paths the redactor replaces. */
  workspace?: string;
}

/** Milliseconds (possibly fractional) since the epoch → nanoseconds as a decimal string, without float overflow. */
export function msToNano(ms: number): string {
  const us = BigInt(Math.round(ms * 1000));
  return (us * 1000n).toString();
}

export function anyValue(v: AttrValue): Record<string, unknown> {
  if (Array.isArray(v)) return { arrayValue: { values: v.map((x) => anyValue(x)) } };
  if (typeof v === 'boolean') return { boolValue: v };
  if (typeof v === 'number') return Number.isInteger(v) && Math.abs(v) <= Number.MAX_SAFE_INTEGER ? { intValue: String(v) } : { doubleValue: v };
  return { stringValue: String(v) };
}

export function keyValues(a: Attrs): { key: string; value: Record<string, unknown> }[] {
  return Object.entries(a).map(([key, value]) => ({ key, value: anyValue(value) }));
}

export interface Scope {
  name: string;
  version: string;
}

export function encodeTraces(resource: Attrs, scope: Scope, spans: SpanRecord[]): string {
  return JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: keyValues(resource), droppedAttributesCount: 0 },
        scopeSpans: [
          {
            scope: { name: scope.name, version: scope.version },
            spans: spans.map((s) => ({
              traceId: s.traceId,
              spanId: s.spanId,
              ...(s.parentSpanId ? { parentSpanId: s.parentSpanId } : {}),
              name: s.name,
              kind: s.kind,
              startTimeUnixNano: s.startTimeUnixNano,
              endTimeUnixNano: s.endTimeUnixNano,
              attributes: keyValues(s.attributes),
              droppedAttributesCount: s.droppedAttributesCount,
              events: s.events.map((e) => ({ timeUnixNano: e.timeUnixNano, name: e.name, attributes: keyValues(e.attributes), droppedAttributesCount: e.droppedAttributesCount })),
              droppedEventsCount: s.droppedEventsCount,
              links: [],
              droppedLinksCount: 0,
              status: s.status.message ? { code: s.status.code, message: s.status.message } : { code: s.status.code },
            })),
          },
        ],
      },
    ],
  });
}

// ------------------------------------------------------------ metrics

export const AGGREGATION_CUMULATIVE = 2;

export interface SumPoint {
  attributes: Attrs;
  value: number;
}
export interface HistogramPoint {
  attributes: Attrs;
  count: number;
  sum: number;
  min: number;
  max: number;
  bucketCounts: number[];
}
export type MetricData =
  | { name: string; description: string; unit: string; kind: 'sum'; monotonic: boolean; isInt: boolean; points: SumPoint[] }
  | { name: string; description: string; unit: string; kind: 'gauge'; isInt: boolean; points: SumPoint[] }
  | { name: string; description: string; unit: string; kind: 'histogram'; bounds: number[]; points: HistogramPoint[] };

export function encodeMetrics(resource: Attrs, scope: Scope, metrics: MetricData[], startNano: string, timeNano: string): string {
  const num = (isInt: boolean, v: number) => (isInt ? { asInt: String(Math.round(v)) } : { asDouble: v });
  return JSON.stringify({
    resourceMetrics: [
      {
        resource: { attributes: keyValues(resource), droppedAttributesCount: 0 },
        scopeMetrics: [
          {
            scope: { name: scope.name, version: scope.version },
            metrics: metrics.map((m) => {
              const head = { name: m.name, description: m.description, unit: m.unit };
              if (m.kind === 'sum')
                return { ...head, sum: { aggregationTemporality: AGGREGATION_CUMULATIVE, isMonotonic: m.monotonic, dataPoints: m.points.map((p) => ({ attributes: keyValues(p.attributes), startTimeUnixNano: startNano, timeUnixNano: timeNano, ...num(m.isInt, p.value) })) } };
              if (m.kind === 'gauge') return { ...head, gauge: { dataPoints: m.points.map((p) => ({ attributes: keyValues(p.attributes), timeUnixNano: timeNano, ...num(m.isInt, p.value) })) } };
              return {
                ...head,
                histogram: {
                  aggregationTemporality: AGGREGATION_CUMULATIVE,
                  dataPoints: m.points.map((p) => ({ attributes: keyValues(p.attributes), startTimeUnixNano: startNano, timeUnixNano: timeNano, count: String(p.count), sum: p.sum, min: p.min, max: p.max, bucketCounts: p.bucketCounts.map(String), explicitBounds: m.bounds })),
                },
              };
            }),
          },
        ],
      },
    ],
  });
}

// ------------------------------------------------------------ the built-in tracer

export type SpanSink = (s: SpanRecord) => void;

/** The redaction a span applies to everything set on it (attributes, event attributes, the status message). */
export interface SpanFilter {
  attrs(attrs: Record<string, unknown>, already: number): { attrs: Attrs; dropped: number };
  text(s: string): string;
}

interface NativeContext {
  span?: NativeSpan;
}

const ROOT_CONTEXT: NativeContext = Object.freeze({});

const randomHex = (bytes: number): string => {
  for (;;) {
    const h = crypto.randomBytes(bytes).toString('hex');
    if (!/^0+$/.test(h)) return h; // all-zero ids are invalid
  }
};

const toMs = (t: unknown): number => (typeof t === 'number' ? t : t instanceof Date ? t.getTime() : Date.now());

export class NativeSpan {
  private rec: SpanRecord;
  private ended = false;
  constructor(
    name: string,
    opts: { kind?: number; attributes?: Record<string, unknown>; startTime?: number | Date },
    parent: NativeSpan | undefined,
    private sink: SpanSink,
    private filter: SpanFilter,
    private maxEvents: number,
  ) {
    const f = filter.attrs(opts.attributes ?? {}, 0);
    this.rec = {
      traceId: parent ? parent.rec.traceId : randomHex(16),
      spanId: randomHex(8),
      ...(parent ? { parentSpanId: parent.rec.spanId } : {}),
      name,
      kind: opts.kind ?? SPAN_KIND.INTERNAL,
      startTimeUnixNano: msToNano(toMs(opts.startTime)),
      endTimeUnixNano: '0',
      attributes: f.attrs,
      droppedAttributesCount: f.dropped,
      events: [],
      droppedEventsCount: 0,
      status: { code: STATUS_CODE.UNSET },
    };
  }
  spanContext(): { traceId: string; spanId: string } {
    return { traceId: this.rec.traceId, spanId: this.rec.spanId };
  }
  setAttribute(key: string, value: unknown): this {
    if (this.ended) return this;
    const already = Object.keys(this.rec.attributes).length - (key in this.rec.attributes ? 1 : 0);
    const f = this.filter.attrs({ [key]: value }, already);
    Object.assign(this.rec.attributes, f.attrs);
    this.rec.droppedAttributesCount += f.dropped;
    return this;
  }
  addEvent(name: string, attributes?: Record<string, unknown>, time?: number): this {
    if (this.ended) return this;
    if (this.rec.events.length >= this.maxEvents) {
      this.rec.droppedEventsCount++;
      return this;
    }
    const f = this.filter.attrs(attributes ?? {}, 0);
    this.rec.events.push({ timeUnixNano: msToNano(time ?? Date.now()), name, attributes: f.attrs, droppedAttributesCount: f.dropped });
    return this;
  }
  setStatus(s: { code: number; message?: string }): this {
    if (!this.ended) this.rec.status = { code: s.code === STATUS_CODE.ERROR ? STATUS_CODE.ERROR : s.code === STATUS_CODE.OK ? STATUS_CODE.OK : STATUS_CODE.UNSET, ...(s.message ? { message: this.filter.text(String(s.message)) } : {}) };
    return this;
  }
  end(time?: number | Date): void {
    if (this.ended) return;
    this.ended = true;
    this.rec.endTimeUnixNano = msToNano(toMs(time));
    try {
      this.sink(this.rec);
    } catch {
      /* telemetry never breaks the loop */
    }
  }
}

/** The subset of @opentelemetry/api that otel.ts uses, backed by NativeSpan. */
export function nativeApi() {
  return {
    trace: {
      setSpan: (ctx: NativeContext | undefined, span: NativeSpan): NativeContext => ({ ...(ctx ?? {}), span }),
    },
    context: { active: (): NativeContext => ROOT_CONTEXT },
    SpanStatusCode: { UNSET: STATUS_CODE.UNSET, OK: STATUS_CODE.OK, ERROR: STATUS_CODE.ERROR },
    SpanKind: { INTERNAL: SPAN_KIND.INTERNAL, SERVER: SPAN_KIND.SERVER, CLIENT: SPAN_KIND.CLIENT },
  };
}

/** A tracer that builds NativeSpans and hands each finished one to `sink`. */
export function nativeTracer(sink: SpanSink, filter: SpanFilter, maxEvents: number) {
  return {
    startSpan(name: string, opts: { kind?: number; attributes?: Record<string, unknown>; startTime?: number | Date } = {}, ctx?: NativeContext): NativeSpan {
      return new NativeSpan(name, opts, ctx?.span, sink, filter, maxEvents);
    },
  };
}
