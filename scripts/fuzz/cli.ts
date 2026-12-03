/**
 * `npm run fuzz:shell -- --seed N --count M [--minutes K] [--out DIR]`: the differential shell fuzzer (F001-F006).
 *
 *   --seed N        run seed (default 1); case i uses caseSeed(N, i), so a run is reproducible
 *   --start I       first case index (to run a long campaign in chunks)
 *   --count M       number of cases (default 500)
 *   --minutes K     stop after K minutes
 *   --out DIR       write report.json, corpus.json (minimised findings) and findings.jsonl there
 *   --minimise N    minimise at most N finding classes (default 20)
 *   --case SEED     print one case (by its case seed): the line, the oracle log, the analysis and the findings
 *   --cmd LINE      the same for a literal command line
 *   --print         only print the generated lines (no sandbox needed)
 *
 * Runs at the lowest CPU priority (nice 19). Refuses to run commands without bubblewrap (F006).
 */
import os from 'node:os';
import { runCampaign, runOne } from './campaign.js';
import { generate } from './grammar.js';
import { caseSeed } from './rng.js';
import { createRoot, disposeRoot } from './sandbox.js';

function arg(name: string): string | undefined {
  const k = process.argv.indexOf(`--${name}`);
  return k >= 0 ? process.argv[k + 1] : undefined;
}
const num = (name: string, d: number) => (arg(name) !== undefined ? Number(arg(name)) : d);

try {
  os.setPriority(19);
} catch {
  /* best effort */
}

const seed = num('seed', 1);
const start = num('start', 0);
const count = num('count', 500);

if (process.argv.includes('--print')) {
  for (let i = start; i < start + count; i++) console.log(`# ${i} (case seed ${caseSeed(seed, i)})\n${generate(caseSeed(seed, i))}\n`);
  process.exit(0);
}

let root;
try {
  root = createRoot();
} catch (e) {
  console.error(`fuzz:shell: ${(e as Error).message}`);
  process.exit(2);
}
const created = root;
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.on(sig, () => {
    disposeRoot(created);
    process.exit(130);
  });
try {
  const one = arg('cmd') ?? (arg('case') !== undefined ? generate(Number(arg('case'))) : undefined);
  if (one !== undefined) {
    const r = runOne(root, one);
    console.log(JSON.stringify({ cmd: r.cmd, ms: r.ms, timedOut: r.timedOut, log: r.log.map((e) => ({ prog: e.prog, argv: e.argv, cwd: e.cwd })), out: r.out, analysis: { writes: r.analysis.writes.map((w) => `${w.op} ${w.path} (${w.by})`), unknownWrites: r.analysis.unknownWrites, rules: r.analysis.rules, yolo: r.analysis.yolo, auto: r.analysis.auto, floor: r.analysis.floor, readOnly: r.analysis.readOnly, error: r.analysis.error }, findings: r.findings }, null, 2));
  } else {
    const t0 = Date.now();
    const rep = runCampaign(root, { seed, start, count, minutes: arg('minutes') ? Number(arg('minutes')) : undefined, out: arg('out'), minimise: num('minimise', 20), log: (s) => console.error(s) });
    console.log(`fuzz:shell seed ${seed} cases ${rep.start}..${rep.start + rep.cases - 1}: ${rep.cases} cases in ${Math.round((Date.now() - t0) / 1000)} s, ${rep.timeouts} timeouts, ${rep.findings} findings, ${Object.values(rep.limits).reduce((a, b) => a + b, 0)} known-limit hits, ${rep.protectedUnknown} protected writes left to "unknown"`);
    for (const [k, v] of Object.entries(rep.byKey).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(5)}  ${k}`);
    for (const [k, v] of Object.entries(rep.limits)) console.log(`  ${String(v).padStart(5)}  (known limit) ${k}`);
    for (const c of rep.classes) if (c.minimised) console.log(`  - ${c.kind} | ${c.key}: ${JSON.stringify(c.minimised)}  [${c.detail}]`);
    process.exitCode = rep.findings ? 1 : 0;
  }
} finally {
  disposeRoot(root);
}
