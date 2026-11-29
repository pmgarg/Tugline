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

export interface Stat {
  median: number;
  min: number;
  max: number;
  runs: number;
}
export interface LatencyReport {
  repo: string;
  sourceFiles: number;
  runs: number;
  /** ms from agent.run() to the first model request */
  firstRequest: Partial<Record<'default cold' | 'default warm' | 'default prewarmed' | 'wait 3000 cold' | 'wait 3000 warm', Stat>>;
  /** ms per turn of a 6-turn tool run against an instant server */
  turnOverhead: Stat;
  /** policy.check() for a bash command, ms */
  permission: { commands: number; samples: number; p50: number; p95: number; max: number };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
const stat = (xs: number[]): Stat => ({ median: round(median(xs)), min: round(Math.min(...xs)), max: round(Math.max(...xs)), runs: xs.length });
const round = (n: number) => Math.round(n * 100) / 100;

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

async function firstRequestMs(repo: string, home: string, agent: Record<string, unknown>, prewarm = false): Promise<number> {
  const srv = await startMockOpenAI({});
  const a = await Agent.create({ workspace: repo, config: benchConfig(srv.url, home, agent), mcp: false, journal: false });
  try {
    if (prewarm) await a.prewarm();
    const t0 = performance.now();
    await a.run('hello');
    return srv.times[0] - t0;
  } finally {
    await a.prewarm().catch(() => undefined); // let the background map build end, so it does not run into the next measurement
    await a.dispose();
    await srv.close();
  }
}

async function turnOverheadMs(repo: string, home: string, turns = 6): Promise<number> {
  const srv = await startMockOpenAI({
    script: (_body: unknown, i: number) => (i < turns - 1 ? { toolCalls: [{ id: `c${i}`, name: 'read_file', arguments: JSON.stringify({ path: 'package.json' }) }] } : { content: 'done' }),
  });
  // the map is not the subject here: it is built (cache warm) before the clock starts
  const a = await Agent.create({ workspace: repo, config: benchConfig(srv.url, home, { repoMapTokens: 0 }), mcp: false, journal: false });
  try {
    const t0 = performance.now();
    await a.run('read package.json repeatedly');
    return (performance.now() - t0) / srv.requests.length;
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

function permissionTimes(repo: string, passes: number): { commands: number; samples: number; p50: number; p95: number; max: number } {
  const corpus = commandCorpus();
  const policy = new PermissionPolicy({ workspace: repo, mode: 'acceptEdits', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] });
  const ms: number[] = [];
  for (let p = 0; p < passes; p++)
    for (const command of corpus) {
      const t0 = performance.now();
      policy.check({ tool: 'bash', kind: 'execute', command });
      ms.push(performance.now() - t0);
    }
  ms.sort((a, b) => a - b);
  const at = (q: number) => ms[Math.min(ms.length - 1, Math.floor(q * ms.length))]!;
  return { commands: corpus.length, samples: ms.length, p50: round(at(0.5)), p95: round(at(0.95)), max: round(ms[ms.length - 1]!) };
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

export async function runLatencyBench(o: { repo?: string; runs?: number; legacy?: boolean; log?: (s: string) => void } = {}): Promise<LatencyReport> {
  const repo = path.resolve(o.repo ?? REPO_ROOT);
  const runs = Math.max(1, o.runs ?? 5);
  const log = o.log ?? (() => undefined);
  const homes: string[] = [];
  const home = () => (homes[homes.push(tmpHome()) - 1] as string);
  try {
    const cold = async (agent: Record<string, unknown>) => {
      const xs: number[] = [];
      for (let i = 0; i < runs; i++) {
        clearRepoMapCache();
        xs.push(await firstRequestMs(repo, home(), agent)); // a fresh home: an empty on-disk cache
      }
      return stat(xs);
    };
    const warm = async (agent: Record<string, unknown>, prewarm = false) => {
      const h = home();
      clearRepoMapCache();
      await firstRequestMs(repo, h, { ...agent, repoMapWaitMs: 60_000 }); // fills the on-disk cache
      const xs: number[] = [];
      for (let i = 0; i < runs; i++) {
        clearRepoMapCache(); // a new process: the in-memory copy is gone, the per-file cache on disk stays
        xs.push(await firstRequestMs(repo, h, agent, prewarm));
      }
      return stat(xs);
    };
    log('first request, default (never wait), cold…');
    const defaultCold = await cold({ repoMapWaitMs: 0 });
    log('first request, default, warm…');
    const defaultWarm = await warm({ repoMapWaitMs: 0 });
    log('first request, default, prewarmed…');
    const defaultPre = await warm({ repoMapWaitMs: 0 }, true);
    // the old default (wait up to 3000 ms for the map), for comparison; the budget test skips it to stay quick
    const legacy = o.legacy !== false;
    log('first request, wait 3000, cold…');
    const waitCold = legacy ? await cold({ repoMapWaitMs: 3000 }) : undefined;
    log('first request, wait 3000, warm…');
    const waitWarm = legacy ? await warm({ repoMapWaitMs: 3000 }) : undefined;
    log('turn overhead…');
    const turns: number[] = [];
    for (let i = 0; i < runs; i++) turns.push(await turnOverheadMs(repo, home()));
    log('permission checks…');
    const sourceFiles = (await import('../src/core/context/repomap.ts')).listSourceFiles(repo).length;
    return {
      repo,
      sourceFiles,
      runs,
      firstRequest: { 'default cold': defaultCold, 'default warm': defaultWarm, 'default prewarmed': defaultPre, ...(waitCold ? { 'wait 3000 cold': waitCold } : {}), ...(waitWarm ? { 'wait 3000 warm': waitWarm } : {}) },
      turnOverhead: stat(turns),
      permission: permissionTimes(repo, 20),
    };
  } finally {
    for (const h of homes) fs.rmSync(h, { recursive: true, force: true });
  }
}

export function formatReport(r: LatencyReport): string {
  const row = (name: string, s: Stat) => `  ${name.padEnd(22)} median ${String(s.median).padStart(8)} ms   min ${String(s.min).padStart(8)}   max ${String(s.max).padStart(8)}   (${s.runs} runs)`;
  return [
    `repo: ${r.repo} (${r.sourceFiles} source files), ${r.runs} runs each, node ${process.version}, ${os.cpus().length} cpu(s)`,
    'time to the first model request (agent.run() → request at the server):',
    ...Object.entries(r.firstRequest).map(([k, v]) => row(k, v!)),
    'harness overhead per turn (6-turn tool run, instant server):',
    row('per turn', r.turnOverhead),
    `permission check per bash command (${r.permission.commands} commands, ${r.permission.samples} samples):`,
    `  p50 ${r.permission.p50} ms   p95 ${r.permission.p95} ms   max ${r.permission.max} ms`,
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
