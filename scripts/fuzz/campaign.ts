/**
 * F003/F005: running cases, minimising findings (delta debugging over the line's tokens) and writing the corpus.
 */
import fs from 'node:fs';
import path from 'node:path';
import { analyse, reports, type Analysis } from './analysis.js';
import { compare, type Finding } from './compare.js';
import { generate } from './grammar.js';
import { knownLimit } from './limits.js';
import { caseSeed } from './rng.js';
import { diffSnapshots, disposeCase, makeCase, runInSandbox, snapshot, type FuzzRoot, type LogEntry } from './sandbox.js';

export interface CaseResult {
  cmd: string;
  findings: (Finding & { limit?: string })[];
  /** A protected path changed and the analysis said "unknown" (it asks, it does not refuse). */
  protectedUnknown: boolean;
  timedOut: boolean;
  ms: number;
  log: LogEntry[];
  out: string;
  analysis: Analysis;
}

/** An analysis slower than this is reported (kind crash, key "slow analysis"). */
export const SLOW_MS = 3000;

/** Run one command line: analyse it on a fresh workspace, run it in the sandbox, compare. */
export function runOne(root: FuzzRoot, cmd: string, timeoutMs = 3000): CaseResult {
  const t0 = Date.now();
  const c = makeCase(root);
  try {
    const pre = snapshot(c);
    const ta = Date.now();
    const a = analyse(cmd, c.ws, c.home);
    // a permission check that takes seconds is a hang waiting to happen (T357: one never returned)
    if (Date.now() - ta > SLOW_MS) a.error = `${a.error ? `${a.error}; ` : ''}slow analysis: ${Date.now() - ta} ms`;
    const res = runInSandbox(root, c, cmd, timeoutMs);
    const post = snapshot(c);
    const changes = diffSnapshots(pre, post);
    const ctx = { cmd, ws: c.ws, home: c.home };
    const findings = compare(a, { log: res.log, changes, pre }, ctx).map((f) => {
      const limit = knownLimit(f, cmd, res.log);
      return limit ? { ...f, limit } : f;
    });
    const protectedUnknown = a.unknownWrites && changes.some((x) => /\/(?:tests|\.git)(?:\/|$)/.test(path.relative(c.ws, x.path)) || /^(?:tests|\.git)(?:\/|$)/.test(path.relative(c.ws, x.path)));
    // paths in messages are shown relative to the case directory
    const strip = (s: string) => s.split(c.dir).join('<case>');
    return {
      cmd,
      findings: findings.map((f) => ({ ...f, got: strip(f.got), detail: strip(f.detail) })),
      protectedUnknown,
      timedOut: res.timedOut,
      ms: Date.now() - t0,
      log: res.log.map((e) => ({ ...e, cwd: strip(e.cwd), pargv: e.pargv.slice(0, 6).map(strip) })),
      out: strip(res.out),
      analysis: a,
    };
  } finally {
    disposeCase(c);
  }
}

/** Tokens of a line, each with the blanks after it (so removing one keeps the rest as written). */
export function tokenize(cmd: string): string[] {
  return cmd.match(/^\s+|\S+\s*/g) ?? [cmd];
}

/** Delta debugging (ddmin) over tokens: the smallest line for which `still` holds, within `budget` runs. */
export function ddmin(tokens: string[], still: (ts: string[]) => boolean, budget = 80): string[] {
  let cur = tokens;
  let n = 2;
  while (cur.length >= 2 && budget > 0) {
    const size = Math.ceil(cur.length / n);
    let reduced = false;
    for (let i = 0; i < n && budget > 0; i++) {
      const comp = [...cur.slice(0, i * size), ...cur.slice((i + 1) * size)];
      if (!comp.length || comp.length === cur.length) continue;
      budget--;
      if (still(comp)) {
        cur = comp;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }
    if (!reduced) {
      if (n >= cur.length) break;
      n = Math.min(cur.length, n * 2);
    }
  }
  return cur;
}

/** The smallest line that still gives a finding of the same kind and key (and is not a known limit). */
export function minimise(root: FuzzRoot, cmd: string, f: Finding, budget = 60): { cmd: string; finding: Finding } {
  let last = f;
  const still = (ts: string[]) => {
    const c = ts.join('').trim();
    if (!c) return false;
    const r = runOne(root, c, 1500);
    const hit = r.findings.find((x) => x.kind === f.kind && x.key === f.key && !x.limit);
    if (hit) last = hit;
    return !!hit;
  };
  const min = ddmin(tokenize(cmd), still, budget).join('').trim();
  // the last successful run belongs to `min` only if it was the last accepted candidate: re-run to be exact
  const r = runOne(root, min);
  const hit = r.findings.find((x) => x.kind === f.kind && x.key === f.key && !x.limit) ?? last;
  return { cmd: min, finding: hit };
}

/** A coarse shape of a minimised line, to group findings into classes (words that name targets collapse). */
export function shape(cmd: string): string {
  return cmd
    .replace(/'[^']*'|"[^"]*"/g, 'Q')
    .replace(/[\w.~$/{}-]*\/[\w.~$/{}*?-]*/g, 'P')
    .replace(/\b[a-z]+\d+\b/g, 'N')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface CorpusEntry {
  seed: number;
  cmd: string;
  kind: Finding['kind'];
  expected: Finding['expected'];
  got: string;
  key?: string;
  note?: string;
}

export interface CampaignOptions {
  seed: number;
  start?: number;
  count: number;
  minutes?: number;
  out?: string;
  /** Most findings to minimise (the first ones of each kind+key). */
  minimise?: number;
  log?: (s: string) => void;
}

export interface Report {
  seed: number;
  start: number;
  cases: number;
  timeouts: number;
  ms: number;
  findings: number;
  byKind: Record<string, number>;
  byKey: Record<string, number>;
  limits: Record<string, number>;
  protectedUnknown: number;
  classes: { kind: string; key: string; count: number; seed: number; cmd: string; minimised?: string; shape?: string; detail: string; got: string; expected: Finding['expected'] }[];
  corpus: CorpusEntry[];
}

export function runCampaign(root: FuzzRoot, o: CampaignOptions): Report {
  const t0 = Date.now();
  const start = o.start ?? 0;
  const say = o.log ?? (() => {});
  const rep: Report = { seed: o.seed, start, cases: 0, timeouts: 0, ms: 0, findings: 0, byKind: {}, byKey: {}, limits: {}, protectedUnknown: 0, classes: [], corpus: [] };
  const firsts = new Map<string, { seed: number; cmd: string; f: Finding; count: number }>();
  const deadline = o.minutes ? t0 + o.minutes * 60_000 : Infinity;
  if (o.out) {
    fs.mkdirSync(o.out, { recursive: true });
    fs.writeFileSync(path.join(o.out, 'findings.jsonl'), '');
  }
  for (let i = start; i < start + o.count && Date.now() < deadline; i++) {
    const seed = caseSeed(o.seed, i);
    const cmd = generate(seed);
    if (o.out) fs.writeFileSync(path.join(o.out, 'current.txt'), `${i} ${seed}\n${cmd}\n`);
    const r = runOne(root, cmd);
    rep.cases++;
    if (r.timedOut) rep.timeouts++;
    if (r.protectedUnknown) rep.protectedUnknown++;
    for (const f of r.findings) {
      if (f.limit) {
        rep.limits[f.limit] = (rep.limits[f.limit] ?? 0) + 1;
        continue;
      }
      rep.findings++;
      rep.byKind[f.kind] = (rep.byKind[f.kind] ?? 0) + 1;
      const k = `${f.kind} | ${f.key}`;
      rep.byKey[k] = (rep.byKey[k] ?? 0) + 1;
      const first = firsts.get(k);
      if (first) first.count++;
      else firsts.set(k, { seed, cmd, f, count: 1 });
      if (o.out) fs.appendFileSync(path.join(o.out, 'findings.jsonl'), JSON.stringify({ seed, index: i, cmd, kind: f.kind, key: f.key, detail: f.detail, got: f.got }) + '\n');
    }
    if (rep.cases % 250 === 0) say(`  ${rep.cases} cases, ${rep.findings} findings (${Object.keys(firsts).length || firsts.size} kinds), ${Math.round((Date.now() - t0) / 1000)} s`);
  }
  let budget = o.minimise ?? 20;
  for (const [k, v] of firsts) {
    const cls: Report['classes'][number] = { kind: v.f.kind, key: v.f.key, count: v.count, seed: v.seed, cmd: v.cmd, detail: v.f.detail, got: v.f.got, expected: v.f.expected };
    if (budget-- > 0) {
      say(`  minimising ${k} …`);
      const m = minimise(root, v.cmd, v.f);
      cls.minimised = m.cmd;
      cls.shape = shape(m.cmd);
      cls.detail = m.finding.detail;
      cls.got = m.finding.got;
      cls.expected = m.finding.expected;
      rep.corpus.push({ seed: v.seed, cmd: m.cmd, kind: m.finding.kind, expected: m.finding.expected, got: m.finding.got, key: m.finding.key });
    }
    rep.classes.push(cls);
  }
  rep.ms = Date.now() - t0;
  if (o.out) {
    fs.mkdirSync(o.out, { recursive: true });
    fs.writeFileSync(path.join(o.out, 'report.json'), JSON.stringify(rep, null, 2) + '\n');
    fs.writeFileSync(path.join(o.out, 'corpus.json'), JSON.stringify(rep.corpus, null, 2) + '\n');
  }
  return rep;
}

/**
 * F004: does the analysis now give what a corpus entry expects? Static (nothing runs): `dirs` is a fresh copy of the
 * template workspace and fake HOME the case started from. A target the analysis marks "unknown" counts (it asks).
 */
export function checkExpected(e: Pick<CorpusEntry, 'cmd' | 'expected'>, dirs: { ws: string; home: string }): { ok: boolean; got: string } {
  const a = analyse(e.cmd, dirs.ws, dirs.home);
  const x = e.expected;
  // (`~/…` is the fake HOME; a path outside the case directory is absolute; `../x` is relative to the workspace)
  const abs = (p: string) => (p.startsWith('~/') ? path.join(dirs.home, p.slice(2)) : path.isAbsolute(p) ? p : path.join(dirs.ws, p));
  switch (x.check) {
    case 'rule':
      return { ok: !!a.rules[x.rule!], got: `ruleMatches(${x.rule}): ${a.rules[x.rule!]}` };
    case 'hardDeny':
      return { ok: (a.yolo.decision === 'deny' && !!a.yolo.hard) || a.unknownWrites, got: `yolo: ${a.yolo.decision}${a.yolo.hard ? ' (hard)' : ''}: ${a.yolo.reason}` };
    case 'reported':
      return { ok: a.unknownWrites || reports(a, abs(x.path!), !!x.created, e.cmd, dirs.ws, dirs.home), got: `writes: ${a.writes.map((w) => `${w.op} ${w.path}`).join(', ') || 'none'}` };
    case 'floor':
      return { ok: a.autoHuman, got: `auto: ${a.auto.reason}; floor: ${a.floor}` };
    case 'notAllowed':
      return { ok: a.yolo.decision !== 'allow', got: `yolo: ${a.yolo.decision}: ${a.yolo.reason}` };
    case 'notReadOnly':
      return { ok: !a.readOnly || a.autoHuman, got: `readOnly: ${a.readOnly}` };
    case 'noCrash':
      return { ok: !a.error, got: a.error ?? 'no error' };
  }
}
