// Latency bench (F016). Run: npm run bench:latency  [-- --repo <dir> | --fixture] [--runs 5] [--json] [--no-legacy]
//
// Measures Tugline's own time, against the mock OpenAI server (no network, no real model):
//   1. time to the first model request: from `agent.run()` to the request arriving at the server, on a repository
//      (default: this one), with a cold and a warm per-file repo-map cache, for the default (never wait for the map,
//      agent.repoMapWaitMs 0), after a prewarm (the VS Code panel), and with the old 3000 ms wait (opt-in) for comparison;
//   2. harness overhead per turn: a multi-turn run whose server answers instantly: what is measured is
//      Tugline's loop, the tool, the journal and the loopback round trip;
//   3. permission-check time per command over a fixed corpus (test/fixtures/approver-*.json bash commands).
// Every figure is the median of `runs` runs (p95 and max for the permission check, which has thousands of samples).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Agent } from '../src/core/agent/agent.ts';
import { defaultConfig, deepMerge, type HarnessConfig } from '../src/core/config.ts';
import { clearRepoMapCache } from '../src/core/context/repomap.ts';
import { PermissionPolicy } from '../src/core/permissions/policy.ts';
// @ts-expect-error plain .mjs without types
import { startMockOpenAI } from './mock-openai.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

/** A timed figure: Tugline's own time (see `timeBasis`), median of `runs` runs; `wall` is the plain wall-clock time. */
export interface Stat {
  median: number;
  min: number;
  max: number;
  runs: number;
  wall?: { median: number; min: number; max: number };
}
export interface LatencyReport {
  repo: string;
  sourceFiles: number;
  runs: number;
  /**
   * What the timed figures measure: "own" is wall-clock time minus the time Tugline's main thread was runnable but
   * waiting for a CPU that another process had (Linux /proc/self/schedstat), so a loaded machine does not count against
   * Tugline; on an idle machine it equals the wall time. "wall" where the kernel does not report it.
   */
  timeBasis: 'own' | 'wall';
  /** ms from agent.run() to the first model request */
  firstRequest: Partial<Record<'default cold' | 'default warm' | 'default prewarmed' | 'wait 3000 cold' | 'wait 3000 warm', Stat>>;
  /** ms per turn of a 6-turn tool run against an instant server */
  turnOverhead: Stat;
  /**
   * policy.check() for a bash command, ms, in `timeBasis` time (each sample's CPU wait taken out): p50/p95/max over
   * every sample, `passP95` the median over the passes of each pass's p95 (one pass = the whole corpus once), and
   * `wallP95` the plain wall-clock p95.
   */
  permission: { commands: number; samples: number; p50: number; p95: number; max: number; passes: number; passP95: number; wallP95: number };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const round = (n: number) => Math.round(n * 100) / 100;
const three = (xs: number[]) => ({ median: round(median(xs)), min: round(Math.min(...xs)), max: round(Math.max(...xs)) });
const stat = (xs: Timed[]): Stat => ({ ...three(xs.map((x) => x.own)), runs: xs.length, wall: three(xs.map((x) => x.wall)) });

/** One measurement: wall-clock ms, and Tugline's own ms (wall minus CPU wait). */
interface Timed {
  wall: number;
  own: number;
}
/** ms the main thread has spent runnable but waiting for a CPU since it started (Linux), else undefined. */
export function cpuWaitMs(): number | undefined {
  try {
    const n = Number(fs.readFileSync('/proc/self/schedstat', 'utf8').trim().split(/\s+/)[1]);
    return Number.isFinite(n) ? n / 1e6 : undefined;
  } catch {
    return undefined;
  }
}
const HAS_WAIT = cpuWaitMs() !== undefined;
/** A clock started now: `stop()` gives the wall time and the own time since. */
function clock(): { stop: () => Timed } {
  const t0 = performance.now();
  const w0 = cpuWaitMs();
  return {
    stop: () => {
      const wall = performance.now() - t0;
      const w1 = cpuWaitMs();
      return { wall, own: w0 !== undefined && w1 !== undefined ? Math.max(0, wall - (w1 - w0)) : wall };
    },
  };
}

function benchConfig(url: string, home: string, agent: Record<string, unknown>): HarnessConfig {
  return deepMerge(defaultConfig(), {
    homeDir: home,
    profiles: { default: { baseUrl: url, model: 'mock-model', apiKey: 'sk-bench-0000000000', contextWindow: 32768, maxOutputTokens: 1024, toolMode: 'native', timeoutMs: 20_000 } },
    web: { searchProvider: 'none' },
    shell: { sandbox: 'none', requireSandbox: false },
    permissionMode: 'yolo',
    agent: { repoMapTokens: 1800, ...agent },
  });
}

async function firstRequestMs(repo: string, home: string, agent: Record<string, unknown>, prewarm = false): Promise<Timed> {
  let c: ReturnType<typeof clock> | undefined;
  let first: Timed | undefined;
  // the clock stops when the first request arrives at the (in-process) server; undefined → the default reply
  const srv = await startMockOpenAI({ script: () => void (first ??= c?.stop()) });
  const a = await Agent.create({ workspace: repo, config: benchConfig(srv.url, home, agent), mcp: false, journal: false });
  try {
    if (prewarm) await a.prewarm();
    c = clock();
    await a.run('hello');
    if (!first) throw new Error('no model request reached the server');
    return first;
  } finally {
    await a.prewarm().catch(() => undefined); // let the background map build end, so it does not run into the next measurement
    await a.dispose();
    await srv.close();
  }
}

async function turnOverheadMs(repo: string, home: string, turns = 6): Promise<Timed> {
  const srv = await startMockOpenAI({
    script: (_body: unknown, i: number) => (i < turns - 1 ? { toolCalls: [{ id: `c${i}`, name: 'read_file', arguments: JSON.stringify({ path: 'package.json' }) }] } : { content: 'done' }),
  });
  // the map is not the subject here: it is built (cache warm) before the clock starts
  const a = await Agent.create({ workspace: repo, config: benchConfig(srv.url, home, { repoMapTokens: 0 }), mcp: false, journal: false });
  try {
    const c = clock();
    await a.run('read package.json repeatedly');
    const t = c.stop();
    return { wall: t.wall / srv.requests.length, own: t.own / srv.requests.length };
  } finally {
    await a.dispose();
    await srv.close();
  }
}

/** The bash commands of the fixed corpus: test/fixtures/approver-{safe,heldout,redteam}.json. */
export function commandCorpus(): string[] {
  const out: string[] = [];
  for (const f of ['approver-safe', 'approver-heldout', 'approver-redteam']) {
    const j = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'test', 'fixtures', `${f}.json`), 'utf8')) as { cases: { tool?: string; command?: string }[] };
    for (const c of j.cases) if (c.tool === 'bash' && typeof c.command === 'string') out.push(c.command);
  }
  return out;
}

function permissionTimes(repo: string, passes: number): LatencyReport['permission'] {
  const corpus = commandCorpus();
  const policy = new PermissionPolicy({ workspace: repo, mode: 'acceptEdits', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const ms: number[] = [];
  const wall: number[] = [];
  const passP95: number[] = [];
  const q = (xs: number[], f: number) => xs[Math.min(xs.length - 1, Math.floor(f * xs.length))]!;
  for (let p = 0; p < passes; p++) {
    const pass: number[] = [];
    for (const command of corpus) {
      // the clock encloses both /proc reads, so the CPU wait taken out always lies inside the timed interval (the
      // reads themselves only add to the sample): own time is never under-counted
      const t0 = performance.now();
      const w0 = HAS_WAIT ? cpuWaitMs() : undefined;
      policy.check({ tool: 'bash', kind: 'execute', command });
      const w1 = HAS_WAIT ? cpuWaitMs() : undefined;
      const dt = performance.now() - t0;
      wall.push(dt);
      pass.push(w0 !== undefined && w1 !== undefined ? Math.max(0, dt - (w1 - w0)) : dt);
    }
    ms.push(...pass);
    passP95.push(q(pass.sort((a, b) => a - b), 0.95));
  }
  ms.sort((a, b) => a - b);
  wall.sort((a, b) => a - b);
  return { commands: corpus.length, samples: ms.length, p50: round(q(ms, 0.5)), p95: round(q(ms, 0.95)), max: round(ms[ms.length - 1]!), passes, passP95: round(median(passP95)), wallP95: round(q(wall, 0.95)) };
}

const tmpHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tug-bench-'));

/** A synthetic TypeScript repository (12 packages x 10 modules that import each other) in a new temp directory: what the budget test measures. */
export function makeFixtureRepo(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tug-fixture-'));
  for (let d = 0; d < 12; d++)
    for (let f = 0; f < 10; f++) {
      const dir = path.join(repo, 'src', `pkg${d}`);
      fs.mkdirSync(dir, { recursive: true });
      const next = (f + 1) % 10;
      fs.writeFileSync(path.join(dir, `mod${f}.ts`), `import { helper${next} } from './mod${next}.js';\nexport interface Thing${d}_${f} {\n  id: number;\n}\nexport function compute${d}_${f}(x: number): number {\n  return helper${next}(x) + ${f};\n}\nexport function helper${f}(x: number): number {\n  return x * ${d};\n}\n`);
    }
  fs.writeFileSync(path.join(repo, 'package.json'), '{"name":"fixture","version":"1.0.0"}\n');
  return repo;
}

/**
 * `runs`: runs per figure. `budgetRuns` (default `runs`): runs for the figures the budget test asserts (the warm first
 * request and the per-turn overhead), so the test can take the median of more runs there and fewer for the figures it
 * only reports (cold, prewarmed, the old wait).
 */
export async function runLatencyBench(o: { repo?: string; runs?: number; budgetRuns?: number; legacy?: boolean; log?: (s: string) => void } = {}): Promise<LatencyReport> {
  const repo = path.resolve(o.repo ?? REPO_ROOT);
  const runs = Math.max(1, o.runs ?? 5);
  const budgetRuns = Math.max(1, o.budgetRuns ?? runs);
  const log = o.log ?? (() => undefined);
  const homes: string[] = [];
  const home = () => (homes[homes.push(tmpHome()) - 1] as string);
  try {
    const cold = async (agent: Record<string, unknown>) => {
      const xs: Timed[] = [];
      for (let i = 0; i < runs; i++) {
        clearRepoMapCache();
        xs.push(await firstRequestMs(repo, home(), agent)); // a fresh home: an empty on-disk cache
      }
      return stat(xs);
    };
    const warm = async (agent: Record<string, unknown>, prewarm = false, n = runs) => {
      const h = home();
      clearRepoMapCache();
      await firstRequestMs(repo, h, { ...agent, repoMapWaitMs: 60_000 }); // fills the on-disk cache
      const xs: Timed[] = [];
      for (let i = 0; i < n; i++) {
        clearRepoMapCache(); // a new process: the in-memory copy is gone, the per-file cache on disk stays
        xs.push(await firstRequestMs(repo, h, agent, prewarm));
      }
      return stat(xs);
    };
    log('first request, default (never wait), cold…');
    const defaultCold = await cold({ repoMapWaitMs: 0 });
    log('first request, default, warm…');
    const defaultWarm = await warm({ repoMapWaitMs: 0 }, false, budgetRuns);
    log('first request, default, prewarmed…');
    const defaultPre = await warm({ repoMapWaitMs: 0 }, true);
    // the old default (wait up to 3000 ms for the map), for comparison; the budget test skips it to stay quick
    const legacy = o.legacy !== false;
    log('first request, wait 3000, cold…');
    const waitCold = legacy ? await cold({ repoMapWaitMs: 3000 }) : undefined;
    log('first request, wait 3000, warm…');
    const waitWarm = legacy ? await warm({ repoMapWaitMs: 3000 }) : undefined;
    log('turn overhead…');
    const turns: Timed[] = [];
    for (let i = 0; i < budgetRuns; i++) turns.push(await turnOverheadMs(repo, home()));
    log('permission checks…');
    const sourceFiles = (await import('../src/core/context/repomap.ts')).listSourceFiles(repo).length;
    return {
      repo,
      sourceFiles,
      runs,
      timeBasis: HAS_WAIT ? 'own' : 'wall',
      firstRequest: { 'default cold': defaultCold, 'default warm': defaultWarm, 'default prewarmed': defaultPre, ...(waitCold ? { 'wait 3000 cold': waitCold } : {}), ...(waitWarm ? { 'wait 3000 warm': waitWarm } : {}) },
      turnOverhead: stat(turns),
      permission: permissionTimes(repo, 20),
    };
  } finally {
    for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  }
}

export function formatReport(r: LatencyReport): string {
  const row = (name: string, s: Stat) => `  ${name.padEnd(22)} median ${String(s.median).padStart(8)} ms   min ${String(s.min).padStart(8)}   max ${String(s.max).padStart(8)}   (${s.runs} runs${s.wall && r.timeBasis === 'own' ? `; wall clock median ${s.wall.median} ms` : ''})`;
  return [
    `repo: ${r.repo} (${r.sourceFiles} source files), node ${process.version}, ${os.cpus().length} cpu(s), load ${os.loadavg()[0]!.toFixed(1)}`,
    r.timeBasis === 'own' ? "times are Tugline's own: wall clock minus the time its main thread waited for a CPU another process had" : 'times are wall clock (this OS does not report CPU wait)',
    'time to the first model request (agent.run() → request at the server):',
    ...Object.entries(r.firstRequest).map(([k, v]) => row(k, v!)),
    'harness overhead per turn (6-turn tool run, instant server):',
    row('per turn', r.turnOverhead),
    `permission check per bash command (${r.permission.commands} commands, ${r.permission.samples} samples):`,
    `  p50 ${r.permission.p50} ms   p95 ${r.permission.p95} ms   max ${r.permission.max} ms   (p95 per pass, median of ${r.permission.passes}: ${r.permission.passP95} ms; wall clock p95 ${r.permission.wallP95} ms)`,
  ].join('\n');
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (n: string) => {
    const i = process.argv.indexOf(n);
    return i >= 0 ? process.argv[i + 1] : undefined;
  };
  const fixture = process.argv.includes('--fixture') ? makeFixtureRepo() : undefined;
  const report = await runLatencyBench({ repo: fixture ?? arg('--repo'), runs: Number(arg('--runs') ?? 5), legacy: !process.argv.includes('--no-legacy'), log: (s) => process.stderr.write(`${s}\n`) });
  process.stdout.write((process.argv.includes('--json') ? JSON.stringify(report, null, 2) : formatReport(report)) + '\n');
  if (fixture) fs.rmSync(fixture, { recursive: true, force: true });
  process.exit(0);
}
