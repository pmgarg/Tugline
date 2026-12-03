/**
 * v1.8 F028 (N47): pass rates per arena contestant over repeated trials, with Wilson 95% score intervals, and which
 * differences between contestants are significant.
 *
 * Pass rate = passes / trials. Every trial counts (a contestant that crashed, timed out or never reached its model
 * counts as not passing, like `tug bench --compare`: no silent drop-outs). Whether rates are measured is a property of
 * the arena, not of one arm (F028 re-review): when the arena has a check (some trial was decided by it, or the arena
 * says so), an arm whose every trial crashed is 0/N, not "not measured". Only an arena without any check has no rates.
 *
 * Significance rule (conservative): two contestants differ significantly only when their 95% Wilson intervals do not
 * overlap. Non-overlapping 95% intervals imply a difference at well below the 5% level, but the converse does not
 * hold: intervals can overlap a little while a two-proportion test would still call the difference significant. So
 * "not significant" here means "not shown by this rule"; run more trials (`--trials N`) to narrow the intervals.
 */
import { wilson } from './compare.js';
import type { ArenaEntry } from './arena.js';

export const SIGNIFICANCE_RULE =
  'Two contestants differ significantly only when their 95% Wilson intervals do not overlap. This is conservative: overlapping intervals can still hide a real difference, so "not significant" means "not shown"; more trials (--trials N) narrow the intervals.';

export interface ArenaArmStats {
  /** the arm's letter (A, B, …) */
  label: string;
  name: string;
  kind: 'model' | 'agent' | 'external';
  trials: number;
  passes: number;
  /** trials the check decided (pass, fail or altered; a trial that crashed while the arena has a check is a fail) */
  checked: number;
  /** trials that crashed or were refused (they count as not passing) */
  errors: number;
  /** passes / trials; null only when the arena has no check (nothing decided any trial of any arm) */
  rate: number | null;
  /** 95% Wilson score interval of the pass rate ([0, 1] when not measured) */
  ci: [number, number];
  costUsd: number;
  tokens: number;
  seconds: number;
  meanCostUsd: number;
  meanTokens: number;
  meanSeconds: number;
}

export interface ArenaPair {
  a: string;
  b: string;
  significant: boolean;
  /** the arm with the higher pass rate, when the difference is significant */
  better?: string;
  reason: string;
}

const round = (x: number, d: number) => Math.round(x * 10 ** d) / 10 ** d;
const armOf = (e: ArenaEntry) => e.arm ?? e.label.replace(/\d+$/, '');

const decided = (e: ArenaEntry) => e.outcome === 'pass' || e.outcome === 'fail' || e.outcome === 'altered';

/**
 * Per-arm pass rates. `measured`: does the arena have a check? (runArena knows; default: some trial of some arm was
 * decided by the check). With a check every trial is in N and only passes count, so crashed trials are failures.
 */
export function armStats(entries: ArenaEntry[], o: { measured?: boolean } = {}): ArenaArmStats[] {
  const measured = o.measured ?? entries.some(decided);
  const order: string[] = [];
  for (const e of entries) if (!order.includes(armOf(e))) order.push(armOf(e));
  return order.sort().map((label) => {
    const rs = entries.filter((e) => armOf(e) === label);
    const first = rs[0]!;
    const trials = rs.length;
    const passes = rs.filter((e) => e.outcome === 'pass').length;
    const checked = rs.filter(decided).length;
    const costUsd = rs.reduce((a, e) => a + e.costUsd, 0);
    const tokens = rs.reduce((a, e) => a + e.tokens, 0);
    const seconds = rs.reduce((a, e) => a + e.seconds, 0);
    return {
      label,
      name: first.armName ?? first.model,
      kind: first.kind ?? 'model',
      trials,
      passes,
      checked,
      errors: rs.filter((e) => e.error).length,
      rate: measured && trials ? passes / trials : null,
      ci: measured && trials ? wilson(passes, trials) : [0, 1],
      costUsd: round(costUsd, 6),
      tokens,
      seconds: round(seconds, 1),
      meanCostUsd: trials ? round(costUsd / trials, 6) : 0,
      meanTokens: trials ? Math.round(tokens / trials) : 0,
      meanSeconds: trials ? round(seconds / trials, 1) : 0,
    };
  });
}

/** Do two intervals share at least one point? (touching counts as overlapping: conservative) */
export function intervalsOverlap(x: [number, number], y: [number, number]): boolean {
  return x[0] <= y[1] && y[0] <= x[1];
}

export const pct = (x: number) => `${(x * 100).toFixed(0)}%`;
export const ciText = (c: [number, number]) => `${pct(c[0])}–${pct(c[1])}`;

/** Every pair of arms, marked significant or not by the interval rule above. */
export function pairwise(arms: ArenaArmStats[]): ArenaPair[] {
  const out: ArenaPair[] = [];
  for (let i = 0; i < arms.length; i++)
    for (let j = i + 1; j < arms.length; j++) {
      const a = arms[i]!;
      const b = arms[j]!;
      if (a.rate === null || b.rate === null) {
        out.push({ a: a.label, b: b.label, significant: false, reason: 'not measured: no check decided pass or fail' });
        continue;
      }
      if (intervalsOverlap(a.ci, b.ci)) {
        out.push({ a: a.label, b: b.label, significant: false, reason: `not significant: the intervals overlap (${ciText(a.ci)} and ${ciText(b.ci)})` });
        continue;
      }
      const better = a.rate > b.rate ? a : b;
      out.push({ a: a.label, b: b.label, significant: true, better: better.label, reason: `significant: ${better.label} ${better.name} passes more often (${ciText(a.ci)} and ${ciText(b.ci)} do not overlap)` });
    }
  return out;
}

/** The report section: pass rates with intervals, then the pairwise verdicts and the rule. */
export function passRateSection(arms: ArenaArmStats[], pairs: ArenaPair[]): string[] {
  const trials = [...new Set(arms.map((a) => a.trials))];
  const lines = [`## Pass rates (${trials.length === 1 ? `${trials[0]} trial${trials[0] === 1 ? '' : 's'}` : 'trials'} per contestant, 95% Wilson intervals)`, ''];
  lines.push('| contestant | kind | passes / trials | pass rate | 95% interval | errors | cost $ | tokens | s | mean $ / trial | mean tokens | mean s |', '|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const a of arms)
    lines.push(`| ${a.label} ${a.name} | ${a.kind} | ${a.passes}/${a.trials} | ${a.rate === null ? 'not measured' : pct(a.rate)} | ${a.rate === null ? '–' : ciText(a.ci)} | ${a.errors} | ${a.costUsd.toFixed(4)} | ${a.tokens} | ${a.seconds} | ${a.meanCostUsd.toFixed(4)} | ${a.meanTokens} | ${a.meanSeconds} |`);
  lines.push('');
  if (pairs.length) {
    lines.push('| pair | verdict |', '|---|---|');
    for (const p of pairs) lines.push(`| ${p.a} vs ${p.b} | ${p.reason} |`);
    const sig = pairs.filter((p) => p.significant);
    lines.push('', sig.length ? `Significant differences: ${sig.map((p) => `${p.better} over ${p.better === p.a ? p.b : p.a}`).join(', ')}.` : 'No difference between contestants is significant.', '');
  }
  lines.push(`Rule: ${SIGNIFICANCE_RULE}`, '');
  return lines;
}
