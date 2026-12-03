/**
 * v1.8 F028: the arena view's data side, pure (no `vscode` import) so node tests cover it: what the Start form
 * becomes (models, external agents, Tugline agent arms as JSON specs, trials), refused while the arena is off
 * (F017/F018, checked again at every start: the config can change while the panel is open), and the result message
 * the webview renders (per-arm pass rates with 95% Wilson intervals and the pairwise significance verdicts).
 */
import type { HarnessConfig } from '../../src/core/config.js';
import { ARENA_MAX_TRIALS, type ArenaResult } from '../../src/core/eval/arena.js';
import { parseContestants, type ContestantSpec } from '../../src/core/eval/arenaSpec.js';
import { armStats, ciText, pairwise, pct, SIGNIFICANCE_RULE } from '../../src/core/eval/arenaStats.js';
import { experimentalRefusal } from './experimentalContext.js';

export interface ArenaStartForm {
  prompt?: unknown;
  models?: unknown;
  agents?: unknown;
  check?: unknown;
  trials?: unknown;
  /** Tugline agent arms (and any other contestant specs) as a JSON array */
  contestants?: unknown;
}

export interface ArenaStartPlan {
  prompt: string;
  models: string[];
  agents: string[];
  contestants: ContestantSpec[];
  trials: number;
  check?: string;
  /** the columns of the view: one per arm */
  columns: { label: string; name: string }[];
}

const split = (s: unknown) => String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

/** The form → the arena's options, or the reason it cannot start (the arena is off, a bad spec, too few contestants). */
export function planArenaStart(config: HarnessConfig, workspace: string, m: ArenaStartForm): { plan: ArenaStartPlan } | { error: string } {
  const off = experimentalRefusal(config, 'arena');
  if (off) return { error: off };
  const prompt = String(m.prompt ?? '').trim();
  if (!prompt) return { error: 'give the task' };
  const models = split(m.models);
  const agents = split(m.agents);
  let contestants: ContestantSpec[] = [];
  const text = String(m.contestants ?? '').trim();
  if (text) {
    try {
      contestants = parseContestants(JSON.parse(text), { config, mode: 'acceptEdits', workspace });
    } catch (e) {
      return { error: `contestants: ${(e as Error).message}` };
    }
  }
  const t = String(m.trials ?? '').trim();
  const trials = t ? Number(t) : 1;
  if (!(Number.isInteger(trials) && trials >= 1 && trials <= ARENA_MAX_TRIALS)) return { error: `trials must be a whole number from 1 to ${ARENA_MAX_TRIALS}` };
  const names = [...models, ...agents, ...contestants.map((c) => c.name)];
  if (names.length < 2) return { error: 'give at least two contestants' };
  return { plan: { prompt, models, agents, contestants, trials, ...(m.check ? { check: String(m.check) } : {}), columns: names.map((name, i) => ({ label: String.fromCharCode(65 + i), name })) } };
}

/** The webview's result message: trials, arms with pass rate and interval text, the verdicts, the rule. */
export function arenaResultMessage(r: ArenaResult): Record<string, unknown> {
  const arms = r.arms ?? armStats(r.entries);
  const pairs = r.pairs ?? pairwise(arms);
  return {
    type: 'result',
    run: r.run,
    trials: r.trials ?? 1,
    entries: r.ranking.map((e) => ({ label: e.label, arm: e.arm ?? e.label, model: e.model, outcome: e.outcome, files: e.files, added: e.added, removed: e.removed, tokens: e.tokens, costUsd: e.costUsd, branch: e.branch, error: e.error })),
    arms: arms.map((a) => ({ label: a.label, name: a.name, kind: a.kind, passes: a.passes, trials: a.trials, rate: a.rate === null ? 'not measured' : pct(a.rate), ci: a.rate === null ? '–' : ciText(a.ci), costUsd: a.costUsd, tokens: a.tokens, seconds: a.seconds })),
    pairs: pairs.map((p) => ({ pair: `${p.a} vs ${p.b}`, significant: p.significant, text: p.reason })),
    rule: SIGNIFICANCE_RULE,
  };
}
