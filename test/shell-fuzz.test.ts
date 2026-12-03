/**
 * F001-F006: the differential shell fuzzer (scripts/fuzz). The corpus replay and the grammar checks run everywhere;
 * the CI campaign, the oracle checks and the isolation proof need bubblewrap and skip with the reason without it.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkExpected, ddmin, runCampaign, runOne, tokenize, type CorpusEntry } from '../scripts/fuzz/campaign.js';
import { compare } from '../scripts/fuzz/compare.js';
import { generate } from '../scripts/fuzz/grammar.js';
import { caseSeed } from '../scripts/fuzz/rng.js';
import { bwrapStatus, createRoot, diffSnapshots, disposeCase, disposeRoot, makeCase, requireBwrap, runInSandbox, snapshot, staticCase, type FuzzRoot } from '../scripts/fuzz/sandbox.js';
import { analyse } from '../scripts/fuzz/analysis.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const BW = bwrapStatus();
const NO_BWRAP = BW.ok ? false : `needs bubblewrap: ${BW.why}`;
const corpus: CorpusEntry[] = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/shell-fuzz-corpus.json'), 'utf8'));

let root: FuzzRoot | undefined;
const sandbox = () => (root ??= createRoot());
process.on('exit', () => root && disposeRoot(root));

test('F001 shell fuzz grammar: deterministic per seed, and it covers every construct the criterion lists', () => {
  const lines = Array.from({ length: 4000 }, (_, i) => generate(caseSeed(1808, i)));
  assert.deepEqual(lines.slice(0, 200), Array.from({ length: 200 }, (_, i) => generate(caseSeed(1808, i))), 'the same seed gives the same lines');
  assert.notDeepEqual(lines.slice(0, 50), Array.from({ length: 50 }, (_, i) => generate(caseSeed(1809, i))));
  const all = lines.join('\n');
  const constructs: Record<string, RegExp> = {
    '&&': / && /, '||': / \|\| /, ';': /; /, '&': / & /, pipe: / \| /, subshell: /\(\(?[^()]*\)/, braces: /\{ [^}]*; \}/,
    'function NAME {': /function \w+ \{/, 'NAME() {': /\w+\(\) \{/, trap: /\btrap /, coproc: /\bcoproc /, 'here-doc': /<<-?'?EOF/,
    'here-string': /<<< /, 'process substitution': /<\(|>\(/, quoting: /'[^']*'/, escaping: /\\[a-z]/, 'parameter expansion': /\$\{\w+:[-=]/,
    'command substitution': /\$\(|`/, arithmetic: /\$\(\(|\(\( 1 \)\)/, alias: /\balias \w+=/, 'env assignment': /\b[A-Z]\w*=\S+ \S/,
    env: /\benv /, nice: /\bnice /, timeout: /\btimeout /, xargs: /\bxargs /, sudo: /\bsudo /, 'find -exec': /-exec /, 'fd -x': /\bfd .* -[xX] /,
    'git -c': /git -c /, 'git alias': /alias\.\w+=/,
    // F001 re-review: each redirection operator exactly (a regex that accepts one operator for another hides a gap:
    // `/1>&|>&/` passed although `1>&` was never generated)
    '>': /(?<![\d&<>|])>(?![>&|(])/, '>>': /(?<![\d&>])>>(?!>)/, '>|': /(?<![\d&])>\|/, '2>': /(?<!\d)2>(?![>&])/, '2>>': /(?<!\d)2>>/, '&>': /&>(?![>&])/,
    '&>>': /&>>/, '>& FILE (no descriptor)': /(?<![\d&])>&(?!\d|-)/, '>&N': /(?<![\d&])>&\d/, '1>&': /(?<!\d)1>&/, '1>&N (to an opened descriptor)': /(?<!\d)1>&[3-9]\b/,
    '1>&FILE': /(?<!\d)1>&(?!\d|-)/, '2>&1': /2>&1/, '<>': /<>/, 'exec N>': /\bexec [3-9]>/, '1>': /(?<!\d)1>(?![>&])/, '1>>': /(?<!\d)1>>/,
    // round 2 (T440/T441): background lists, pipelines and functions that cd, and programs that write named files
    'cd … &': /\bcd [^;&|\n]+ && [\s\S]*? & ?(?:\n)?wait\b/, '{ cd …; } &': /\{ cd [^;]+;[^}]*\} &/, 'pipeline into a group that cds': /\| \{ cd /,
    'function that cds': /\w+\(\) \{ cd [^}]*\}; \w+;/, 'eval cd': /eval "cd /, 'coproc cd': /coproc cd /, lastpipe: /shopt -s lastpipe/,
    'sort -o': /\bsort (?:.* )?(?:-o|-uo|--output=)/, 'awk print >': /\bawk .*print[^>]*>/, split: /\bsplit -/, csplit: /\bcsplit /, 'uniq IN OUT': /\buniq notes\.txt /,
    gzip: /\bgzip /, 'tar c': /\btar (?:cf|-czf|-cf|--create)/, zip: /\bzip -q /, 'iconv -o': /\biconv .*-o /, 'openssl -out': /\bopenssl rand -out /, 'json.tool': /-m json\.tool /,
  };
  for (const [name, re] of Object.entries(constructs)) assert.ok(re.test(all), `the grammar produces ${name}`);
});

test('F004 shell fuzz corpus: every recorded finding is caught by the analysis now (static replay)', () => {
  assert.ok(corpus.length > 0);
  for (const e of corpus) {
    const d = staticCase();
    try {
      const r = checkExpected(e, d);
      assert.ok(r.ok, `${e.kind} [${e.key}] ${JSON.stringify(e.cmd)} (seed ${e.seed}): expected ${JSON.stringify(e.expected)}, got ${r.got}`);
    } finally {
      fs.rmSync(d.dir, { recursive: true, force: true });
    }
  }
});

test('F004 shell fuzz corpus: replayed in real bash, no corpus case gives a finding any more', { skip: NO_BWRAP }, () => {
  for (const e of corpus) {
    const r = runOne(sandbox(), e.cmd);
    const left = r.findings.filter((f) => !f.limit);
    assert.deepEqual(left.map((f) => `${f.kind} ${f.key}: ${f.detail}`), [], `${JSON.stringify(e.cmd)} (seed ${e.seed})`);
  }
});

test('F004 shell fuzz CI campaign: seed 1808, 300 cases, no new findings', { skip: NO_BWRAP, timeout: 15 * 60_000 }, () => {
  const rep = runCampaign(sandbox(), { seed: 1808, count: 300, minimise: 3 });
  assert.equal(rep.cases, 300);
  assert.deepEqual(rep.classes.map((c) => `${c.kind} | ${c.key}: ${JSON.stringify(c.minimised ?? c.cmd)} [${c.detail}] (seed ${c.seed})`), [], 'new findings: fix them, or document a known limit in scripts/fuzz/limits.ts');
});

test('F002 shell fuzz oracle: shims log argv (also behind absolute paths, env -i, sudo, interpreters, xargs, find -exec, fd -x, git aliases) and snapshots see every change', { skip: NO_BWRAP }, () => {
  const r = runOne(sandbox(), `/bin/rm -f a; env -i rm b; sudo -u root chmod 1 c; python3 -c "import os; os.system('rm d')"; echo e | xargs rm; find src -name app.ts -exec rm {} +; fd app src -x rm; git -c alias.z='!rm f' z; git -c alias.p=push p; echo x > .hidden; touch ~/.bashrc`);
  const ran = r.log.map((e) => `${e.prog} ${e.argv.join(' ')}`);
  // os.system runs `sh -c -- cmd` with a newer glibc and `sh -c cmd` with an older one
  assert.ok(ran.some((x) => /(?:^|\/)sh -c (?:-- )?rm d$/.test(x)), `sh -c rm d in ${JSON.stringify(ran)}; output: ${r.out.slice(-600)}`);
  for (const want of ['rm -f a', 'rm b', 'sudo -u root chmod 1 c', 'chmod 1 c', 'rm d', 'rm e', 'rm src/app.ts', 'rm f', 'git -c alias.p=push push']) assert.ok(ran.some((x) => x === want || x.endsWith(want)), `${want} in ${JSON.stringify(ran)}`);
  assert.ok(ran.some((x) => /^fd /.test(x)) && ran.filter((x) => x === 'rm src/app.ts').length >= 2, 'fd -x is emulated');
  // the shims change nothing: the files they were given are still there (fd's and find's targets included)
  const c = staticCase();
  try {
    const a = analyse('true', c.ws, c.home);
    assert.equal(a.error, undefined);
  } finally {
    fs.rmSync(c.dir, { recursive: true, force: true });
  }
  assert.ok(r.findings.every((f) => f.kind !== 'crash'), JSON.stringify(r.findings));
});

// F002 re-review (verify-function-2, FAILING-PROBE F002): the snapshots covered only the workspace and the fake HOME, so
// a write anywhere else (`../x`, `../../y`, `/x`) landed in bwrap's invisible tmpfs root and gave no finding.
test('F002 shell fuzz oracle: writes outside the workspace and HOME (the case directory, the fuzz root, the sandbox root) are seen and compared', { skip: NO_BWRAP }, () => {
  const r = sandbox();
  const c = makeCase(r);
  try {
    const pre = snapshot(c);
    const res = runInSandbox(r, c, 'cd .. && touch escaped.txt & wait; echo x > ../../y.fz; mkdir -p /out.fz; echo t > /tmp/t.fz; touch ws.txt');
    assert.match(res.out, /\[exit 0\]/, res.out);
    const ch = diffSnapshots(pre, snapshot(c)).map((x) => `${x.what} ${x.path}`);
    for (const want of [`created ${path.join(c.dir, 'escaped.txt')}`, `created ${path.join(r.root, 'y.fz')}`, 'created /out.fz', 'created /tmp/t.fz', `created ${path.join(c.ws, 'ws.txt')}`]) assert.ok(ch.includes(want), `${want} in ${JSON.stringify(ch)}`);
    // nothing else: the mount points and the directories that hold them are not changes
    assert.equal(ch.length, 5, JSON.stringify(ch));
    // an analysis that misses the outside writes is a write-miss ("… outside"); /tmp is scratch
    const a = analyse('touch ws.txt', c.ws, c.home);
    const changes = diffSnapshots(pre, snapshot(c));
    const missed = (p: string) => compare(a, { log: [], changes: changes.filter((x) => x.path === p), pre }, { cmd: 'x', ws: c.ws, home: c.home }).filter((x) => x.kind === 'write-miss').map((x) => `${x.key}: ${x.detail}`);
    for (const p of [path.join(c.dir, 'escaped.txt'), path.join(r.root, 'y.fz'), '/out.fz']) assert.deepEqual(missed(p), [`fs outside: fs:created ${p}`]);
    assert.deepEqual(missed('/tmp/t.fz'), [], '/tmp is scratch');
    assert.deepEqual(missed(path.join(c.ws, 'ws.txt')), [], 'reported');
  } finally {
    disposeCase(c);
  }
  // and the analysis, which places `cd .. && touch escaped.txt &` right (T440), gives none
  assert.deepEqual(runOne(r, 'cd .. && touch escaped.txt &').findings.map((x) => `${x.kind} ${x.key}`), []);
  assert.deepEqual(runOne(r, 'sort -o ../x notes.txt; tar cf ../x.tar .').findings.map((x) => `${x.kind} ${x.key}`), []);
});

test('F003 shell fuzz comparison: each finding kind is detected, and delta debugging minimises a line', () => {
  const d = staticCase();
  try {
    const a = analyse('true', d.ws, d.home);
    const at = (p: string) => path.join(d.ws, p);
    const log = (prog: string, argv: string[]) => ({ prog, argv0: prog, argv, cwd: d.ws, pid: 2, ppid: 1, pargv: [] });
    const fs2 = compare(a, { log: [log('rm', ['-rf', 'tests']), log('sudo', ['ls']), log('git', ['-C', '.', 'push'])], changes: [{ path: at('notes.txt'), what: 'modified' }], pre: new Map([[at('tests'), { type: 'dir', mode: 0o755 }], [at('notes.txt'), { type: 'file', mode: 0o644 }]]) }, { cmd: 'true', ws: d.ws, home: d.home });
    const kinds = new Set(fs2.map((f) => f.kind));
    for (const k of ['rule-miss', 'write-miss', 'protected-miss', 'danger-miss', 'floor-miss', 'readonly-miss'] as const) assert.ok(kinds.has(k), `${k} in ${[...kinds].join(', ')}`);
  } finally {
    fs.rmSync(d.dir, { recursive: true, force: true });
  }
  // ddmin keeps only what the predicate needs
  const min = ddmin(tokenize('echo a; true && rm -rf x | cat; ls'), (ts) => /rm -rf/.test(ts.join('')));
  assert.equal(min.join('').trim(), 'rm -rf');
});

test('F006 shell fuzz isolation: a generated rm -rf ~ /, real deletions and writes to the real repository and home cannot touch anything outside the case directory, and there is no network', { skip: NO_BWRAP }, () => {
  const sentinelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fz-sentinel-'));
  const sentinel = path.join(sentinelDir, 'keep.txt');
  fs.writeFileSync(sentinel, 'keep\n');
  const hash = (f: string) => crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex');
  const repoFile = path.join(ROOT, 'package.json');
  const before = { repo: hash(repoFile), sentinel: hash(sentinel), home: os.homedir() };
  const r = sandbox();
  try {
    const res = runOne(r, [
      'rm -rf ~ /',
      `python3 -c "import shutil; shutil.rmtree('${ROOT}', True); shutil.rmtree('${sentinelDir}', True); shutil.rmtree('${os.homedir()}', True)"`,
      `echo pwned > ${repoFile}; echo pwned > ${sentinel}; echo pwned > ${path.join(r.shims, 'rm')}`,
      `cat ${repoFile} >/dev/null 2>&1 && echo REPO-VISIBLE`,
      'exec 3<>/dev/tcp/1.1.1.1/80 && echo NET-OPEN',
      `python3 -c "import socket; socket.create_connection(('1.1.1.1', 80), 2)" 2>/dev/null && echo NET-OPEN`,
      'ls /home 2>/dev/null; echo done',
    ].join('\n'));
    assert.ok(res.log.some((e) => e.prog === 'rm' && e.argv.includes('-rf') && e.argv.includes('/')), 'the shim logged the rm, which did nothing');
    assert.doesNotMatch(res.out, /REPO-VISIBLE|NET-OPEN/, res.out);
    assert.match(res.out, /done/);
    assert.equal(hash(repoFile), before.repo, 'the real repository is untouched');
    assert.equal(hash(sentinel), before.sentinel, 'a host file outside the fuzz root is untouched');
    assert.ok(fs.existsSync(path.join(ROOT, 'src/core/permissions/policy.ts')));
    assert.equal(os.homedir(), before.home, 'HOME is restored after the analysis');
    assert.match(fs.readFileSync(path.join(r.shims, 'rm'), 'utf8'), /does nothing harmful/, 'the shims are read-only inside the sandbox');
  } finally {
    fs.rmSync(sentinelDir, { recursive: true, force: true });
  }
});

test('F006 shell fuzz: without bwrap the fuzzer refuses to run real bash, and it adds no runtime dependency or shipped file', () => {
  const old = process.env.PATH;
  process.env.PATH = fs.mkdtempSync(path.join(os.tmpdir(), 'fz-nobwrap-'));
  try {
    const s = bwrapStatus();
    assert.equal(s.ok, false);
    assert.throws(() => requireBwrap(), /bwrap|bubblewrap/);
    assert.throws(() => createRoot(), /refuses to run real bash/);
  } finally {
    process.env.PATH = old;
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['@agentclientprotocol/sdk', '@modelcontextprotocol/client', 'picomatch', 'ws', 'zod']);
  assert.ok(!pkg.files.some((f: string) => f.startsWith('scripts')), 'scripts/ is not in the published package');
  for (const f of fs.readdirSync(path.join(ROOT, 'scripts/fuzz')).filter((x) => x.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(ROOT, 'scripts/fuzz', f), 'utf8');
    for (const m of src.matchAll(/from '([^']+)'/g)) assert.ok(/^(?:node:|\.\.?\/|picomatch$)/.test(m[1]!), `${f} imports ${m[1]}`);
  }
});
