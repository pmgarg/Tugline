/**
 * T335: the scripts a package manager or make runs for a command.
 *
 * `npm run lint`, `npm test`, `yarn typecheck`, `make test` say nothing about what they do; the body of the script
 * (package.json `scripts`, a Makefile recipe) does. A hostile repository (or an earlier, human-approved edit) can put
 * `curl -F f=@.env …` behind an innocent name. The prefilter reads the bodies the command would run and judges each one
 * like a command line (prefilter.ts).
 *
 * Round 2 (review/verified/v18-security.json T335), by construction instead of by spelling:
 *  - Where: the directory of every command is a SET of candidates. `cd`/`pushd`/`popd`, subshells and `env -C` only add
 *    to it (a `cd` that fails, a subshell that ends or a `popd` leave the shell in a directory already in the set), and a
 *    directory only known at run time (`cd $X`, `--prefix $X`, `make -C $(X)`) adds every package/Makefile directory of
 *    the workspace.
 *  - Package managers (npm, pnpm, yarn, bun, node --run, npm-run-all/run-s/run-p, concurrently): options are scanned
 *    anywhere before `--`; workspace and filter options in any spelling (`-w`, `--workspace[=]`, `--workspaces`,
 *    `--filter`, `-F`, `-r`, `--recursive`, `yarn workspace(s)`, a project .npmrc or npm_config_* that selects
 *    workspaces) and every command that installs (the install lifecycle runs in every workspace) judge the scripts of
 *    EVERY package manifest of the workspace (union), not one chosen spelling. Script names: after `run` every
 *    positional word could be the script (union); the npm commands that run lifecycle scripts (install family, ci,
 *    cit/install-test, rebuild, pack, version, publish, link, update, dedupe, prune, uninstall, audit fix,
 *    test/start/stop/restart) map to their lifecycle sets; an npm subcommand we do not know runs the union of all
 *    scripts. pre/post hooks of every name are included.
 *  - make: GNU make's option grammar (clustered short options, attached and separate arguments: `-Ctools`, `-kj4`,
 *    `-j lint` where `lint` is a target because -j only takes a number, `-f FILE`, `--file=`, `-I`, `-o`, `-W`, `-l N`,
 *    `--eval`), command-line `VAR=value` overrides, `.DEFAULT_GOAL`, recipes of the targets and their prerequisites;
 *    make variables are EXPANDED from their definitions (all alternatives: conditionals, `+=`, target-specific and
 *    command-line values, `define` blocks; make's built-in RM/MAKE/CC…), so `$(EV)` is judged as the command it holds.
 *    A target with no explicit rule (pattern/implicit/`.DEFAULT`), an `include` that cannot be read, or a recipe line
 *    after `.RECIPEPREFIX`/`.ONESHELL` changes is judged as the union of every recipe in the makefiles.
 *  - Fail closed: anything past a limit (body count, file size, directory walk, variable expansion) or a form that
 *    cannot be judged (`make --eval`, `-f -`, a computed program for SHELL/script-shell) returns `unknown`, and the
 *    prefilter escalates; it is never treated as clean.
 * Not covered (documented limits): code in files a script runs (`node scripts/x.js`, a yarnPath/bunfig preload file),
 * the install scripts of dependencies downloaded from a registry, just/task/invoke runners, make's `$(eval …)`/`$(call …)`
 * results beyond plain variable expansion (the text of their arguments is still judged).
 */
import fs from 'node:fs';
import path from 'node:path';
import picomatch from 'picomatch';
import { normalizeCommand } from './normalize.js';
import { shellQuote } from './callChecks.js';

const MAX_FILE = 1024 * 1024;
const MAX_BODIES = 256;
const WALK_ENTRIES = 50_000;
const WALK_DEPTH = 8;

export interface ScriptBody {
  /** Where the body comes from (`web/package.json script "verify"`, `Makefile target "lint"`). */
  where: string;
  body: string;
  /** The directory the body runs in. */
  cwd: string;
}
export interface Bodies {
  bodies: ScriptBody[];
  /** Why what runs cannot be determined (the caller fails closed), when it cannot. */
  unknown?: string;
}

class Unknown extends Error {}
const unknown = (why: string): never => {
  throw new Unknown(why);
};

function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE) unknown(`${file} is too large to check`);
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e instanceof Unknown) throw e;
    return null;
  }
}

const rel = (base: string, f: string) => path.relative(base, f) || path.basename(f);

/** Directories under `root` holding one of `names` (bounded walk, node_modules/.git skipped; past the bound: unknown). */
function dirsWith(root: string, names: string[], maxDepth = WALK_DEPTH): string[] {
  const out: string[] = [];
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (ents.some((e) => e.isFile() && names.includes(e.name))) out.push(dir);
    if (depth >= maxDepth) {
      // a pattern's own depth is exact; the full walk cannot stop early without failing open
      if (maxDepth === WALK_DEPTH && ents.some((e) => e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git')) unknown(`directories nested deeper than ${WALK_DEPTH} levels cannot all be checked`);
      return;
    }
    for (const e of ents) {
      if (++seen > WALK_ENTRIES) unknown(`the workspace is too large to find every ${names.join('/')}`);
      if (!e.isDirectory() || e.name === 'node_modules' || e.name === '.git') continue;
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

// ------------------------------------------------------------ package managers

const LIFECYCLE_INSTALL = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
/** npm commands and the lifecycle scripts they run in the package (and, for installs, in every workspace). */
const NPM_LIFECYCLE: Record<string, string[]> = {
  install: LIFECYCLE_INSTALL,
  test: ['pretest', 'test', 'posttest'],
  start: ['prestart', 'start', 'poststart'],
  stop: ['prestop', 'stop', 'poststop'],
  restart: ['prerestart', 'restart', 'postrestart', 'prestop', 'stop', 'poststop', 'prestart', 'start', 'poststart'],
  pack: ['prepack', 'prepare', 'postpack'],
  publish: ['prepublishOnly', 'prepack', 'prepare', 'postpack', 'prepublish', 'publish', 'postpublish'],
  version: ['preversion', 'version', 'postversion'],
  rebuild: ['preinstall', 'install', 'postinstall', 'prepare'],
  uninstall: ['preuninstall', 'uninstall', 'postuninstall', ...LIFECYCLE_INSTALL],
};
/** Spellings npm accepts for each (npm's own alias and typo table), and the commands that reify (install). */
const NPM_ALIAS: Record<string, string> = {
  i: 'install', in: 'install', ins: 'install', inst: 'install', insta: 'install', instal: 'install', isnt: 'install', isnta: 'install', isntal: 'install', isntall: 'install', add: 'install', ci: 'install', 'clean-install': 'install', ic: 'install', 'install-clean': 'install', isntall_clean: 'install',
  update: 'install', up: 'install', upgrade: 'install', udpate: 'install', dedupe: 'install', ddp: 'install', prune: 'install', link: 'install', ln: 'install', 'audit-fix': 'install',
  t: 'test', tst: 'test', rb: 'rebuild', remove: 'uninstall', rm: 'uninstall', r: 'uninstall', un: 'uninstall', unlink: 'uninstall',
};
/** install + test */
const NPM_INSTALL_TEST = new Set(['cit', 'it', 'install-test', 'install-ci-test', 'clean-install-test', 'sit']);
const RUN_WORDS = new Set(['run', 'run-script', 'rum', 'urn', 'rn']);
/** npm commands that run no package script. */
const NPM_NO_SCRIPTS = new Set(['access', 'adduser', 'audit', 'bugs', 'cache', 'completion', 'config', 'c', 'deprecate', 'diff', 'dist-tag', 'docs', 'doctor', 'edit', 'exec', 'x', 'explain', 'why', 'explore', 'find-dupes', 'fund', 'get', 'help', 'help-search', 'hook', 'init', 'create', 'innit', 'list', 'ls', 'll', 'la', 'login', 'logout', 'org', 'outdated', 'owner', 'author', 'ping', 'pkg', 'prefix', 'profile', 'query', 'repo', 'root', 'sbom', 'search', 'find', 's', 'se', 'set', 'shrinkwrap', 'star', 'stars', 'team', 'token', 'unpublish', 'unstar', 'view', 'v', 'info', 'show', 'whoami', 'bin', 'home']);
/** Built-in commands of yarn / pnpm / bun that are not script names (anything else runs the script of that name, when there is one). */
const PM_BUILTINS = new Set(['add', 'remove', 'rm', 'uninstall', 'un', 'upgrade', 'up', 'update', 'outdated', 'list', 'ls', 'info', 'view', 'why', 'audit', 'config', 'cache', 'init', 'create', 'link', 'unlink', 'pack', 'publish', 'login', 'logout', 'whoami', 'version', 'exec', 'dlx', 'x', 'help', 'import', 'store', 'dedupe', 'prune', 'rebuild', 'fetch', 'patch', 'plugin', 'set', 'node', 'bin', 'root', 'global', 'env', 'owner', 'search', 'doctor', 'explain', 'fund', 'ping', 'prefix', 'query', 'repo', 'docs', 'bugs', 'licenses', 'constraints', 'npm', 'dlx', 'install', 'i', 'ci', 'test', 't', 'start', 'run', 'run-script', 'workspace', 'workspaces', 'recursive', 'build', 'pm', 'upgrade-interactive']);
/** Options of the package managers that take the next word as their value (else an option is a flag; `--opt=v` always carries its own). */
const PM_VALUE_OPTS = new Set(['--registry', '--cache', '--userconfig', '--globalconfig', '--loglevel', '--tag', '--otp', '--scope', '--reporter', '--network-concurrency', '--mutex', '--modules-folder', '--cache-folder', '--test-name-pattern', '--timeout', '--script-shell', '--node-options', '--access', '--preid', '--omit', '--include', '--install-strategy', '--lockfile-dir', '--virtual-store-dir', '--store-dir', '--config']);
const DIR_OPTS = new Set(['--prefix', '-C', '--dir', '--cwd']);
const WS_OPTS = new Set(['-w', '--workspace', '--filter', '-F', '--filter-prod', '--workspace-root']);
const WS_FLAGS = new Set(['--workspaces', '-ws', '-r', '--recursive', '--include-workspace-root', '-W', '--all', '-A']);

interface Manifest {
  dir: string;
  scripts: Record<string, string>;
}

function manifest(dir: string): Manifest | null {
  const raw = readSmall(path.join(dir, 'package.json'));
  if (raw === null) return null;
  try {
    const s = (JSON.parse(raw) as { scripts?: unknown }).scripts;
    const scripts = s && typeof s === 'object' ? Object.fromEntries(Object.entries(s as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string')) : {};
    return { dir, scripts };
  } catch {
    return null; // the package manager refuses an unparsable package.json too
  }
}

/**
 * The project's own package-manager configuration in `dir`: workspace selection (npm `workspace`/`workspaces` in .npmrc)
 * and settings that replace the program every script runs under (`script-shell`, `node-options` in .npmrc; yarn's
 * `yarnPath` / `yarn-path`): T410.
 */
function projectPmConfig(dir: string): { allWorkspaces: boolean; runner?: string } {
  const out: { allWorkspaces: boolean; runner?: string } = { allWorkspaces: false };
  const npmrc = readSmall(path.join(dir, '.npmrc'));
  if (npmrc) {
    for (const line of npmrc.split(/\r?\n/)) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      const k = m[1]!.toLowerCase();
      if (k === 'workspace' || k === 'workspaces' || k === 'include-workspace-root') out.allWorkspaces = true;
      const v = m[2]!.replace(/^["']|["']$/g, '');
      if (k === 'script-shell' && v && !/^(?:(?:\/usr)?\/bin\/)?(?:sh|bash|dash|zsh)$/.test(v)) out.runner ??= `.npmrc script-shell = ${v}`;
      // node-options that load code into every node process (`--require`, `--import`, loaders)
      if (k === 'node-options' && /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|--experimental-(?:vm-)?modules?-?\w*)(?:[=\s]|$)/.test(v)) out.runner ??= `.npmrc node-options = ${v}`;
    }
  }
  const yrc = readSmall(path.join(dir, '.yarnrc.yml'));
  const ym = yrc?.match(/^\s*yarnPath\s*:\s*(.+)$/m);
  if (ym) out.runner ??= `.yarnrc.yml yarnPath: ${ym[1]!.trim()}`;
  const y1 = readSmall(path.join(dir, '.yarnrc'))?.match(/^\s*yarn-path\s+(.+)$/m);
  if (y1) out.runner ??= `.yarnrc yarn-path ${y1[1]!.trim()}`;
  return out;
}

/** Workspace member patterns declared at `dir` (package.json `workspaces`, pnpm-workspace.yaml `packages`, lerna.json `packages`), or null. */
function declaredWorkspaces(dir: string): string[] | null {
  const pats: string[] = [];
  let found = false;
  const raw = readSmall(path.join(dir, 'package.json'));
  if (raw !== null) {
    try {
      const w = (JSON.parse(raw) as { workspaces?: unknown }).workspaces;
      const list = Array.isArray(w) ? w : w && typeof w === 'object' && Array.isArray((w as { packages?: unknown }).packages) ? (w as { packages: unknown[] }).packages : null;
      if (list) {
        found = true;
        pats.push(...list.filter((x): x is string => typeof x === 'string'));
      }
    } catch {
      /* unparsable: nothing runs from it */
    }
  }
  const yaml = readSmall(path.join(dir, 'pnpm-workspace.yaml'));
  if (yaml !== null) {
    found = true;
    let inPackages = false;
    for (const line of yaml.split(/\r?\n/)) {
      if (/^packages\s*:/.test(line)) inPackages = true;
      else if (/^\S/.test(line)) inPackages = false;
      else if (inPackages) {
        const m = line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/);
        if (m) pats.push(m[1]!);
      }
    }
  }
  const lerna = readSmall(path.join(dir, 'lerna.json'));
  if (lerna !== null) {
    try {
      const p = (JSON.parse(lerna) as { packages?: unknown }).packages;
      if (Array.isArray(p)) {
        found = true;
        pats.push(...p.filter((x): x is string => typeof x === 'string'));
      }
    } catch {
      /* ignore */
    }
  }
  return found ? pats : null;
}

/** Directories matching workspace patterns under `root` that hold a package.json (negations ignored: union). */
function memberDirs(root: string, patterns: string[]): string[] {
  const out = new Set<string>();
  for (const raw of patterns) {
    if (raw.startsWith('!')) continue;
    const pat = raw.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!pat) continue;
    const segs = pat.split('/');
    const first = segs.findIndex((x) => /[*?[{]/.test(x));
    if (first < 0) {
      out.add(path.resolve(root, pat));
      continue;
    }
    const start = path.resolve(root, segs.slice(0, first).join('/'));
    const isMatch = picomatch(pat, { dot: false });
    for (const d of dirsWith(start, ['package.json'], pat.includes('**') ? WALK_DEPTH : segs.length - first)) {
      if (isMatch(path.relative(root, d).split(path.sep).join('/'))) out.add(d);
    }
  }
  return [...out];
}

/**
 * The manifests an invocation from `base` could run scripts in: `base` alone, or with `all` (a workspace option, an
 * install, a workspace-selecting config) also the workspace root above it and every declared member (union).
 */
function manifestsFor(base: string, all: boolean): Manifest[] {
  const dirs = new Set([base]);
  if (all) {
    for (let d = base, k = 0; k < 32; d = path.dirname(d), k++) {
      const pats = declaredWorkspaces(d);
      if (pats) {
        dirs.add(d);
        for (const m of memberDirs(d, pats)) dirs.add(m);
        break;
      }
      if (path.dirname(d) === d) break;
    }
  }
  return [...dirs].map(manifest).filter((m): m is Manifest => !!m);
}

/** Script names `names` (with pre/post hooks) in the manifests, as bodies. */
function scriptsOf(ms: Manifest[], names: Iterable<string> | 'all', hooks: boolean, cwd: string): ScriptBody[] {
  const out: ScriptBody[] = [];
  for (const m of ms) {
    const want = new Set<string>();
    const list = names === 'all' ? [] : [...names];
    // a script name only known at run time (`npm run $S`, `npm run "$(…)"`): every script (union)
    if (names === 'all' || list.some((n) => /[$`*?[]/.test(n))) for (const n of Object.keys(m.scripts)) want.add(n);
    else
      for (const n of list) {
        want.add(n);
        if (hooks) want.add(`pre${n}`).add(`post${n}`);
      }
    for (const n of want) if (Object.prototype.hasOwnProperty.call(m.scripts, n)) out.push({ where: `${rel(cwd, path.join(m.dir, 'package.json'))} script "${n}"`, body: m.scripts[n]!, cwd: m.dir });
  }
  return out;
}

/** Local folders an install names (`npm i ./tools/pkg`, `file:../x`, `link:x`): their lifecycle scripts run too. */
function localPackages(base: string, words: string[]): Manifest[] {
  const out: Manifest[] = [];
  for (const w of words) {
    const spec = w.replace(/^(?:[\w@./-]+@)?(?:file|link|portal|workspace):/, '');
    if (!/^(?:\.{1,2}(?:\/|$)|\/|~\/)/.test(spec) && spec === w) continue;
    const m = manifest(path.resolve(base, spec.replace(/^~(?=\/)/, process.env.HOME ?? '~')));
    if (m) out.push(m);
  }
  return out;
}

/** Scripts a package-manager command (argv as written) runs from directory `dir`. */
function pmBodies(argv: string[], dir: string, env: string[]): ScriptBody[] {
  const prog = argv[0]!;
  let base = dir;
  let all = env.some((e) => /^npm_config_(?:workspaces?|include_workspace_root|filter|recursive)=/i.test(e));
  if (env.some((e) => /^npm_config_(?:prefix|script_shell|node_options)=/i.test(e))) unknown('npm configuration set in the environment changes what runs');
  const pos: string[] = [];
  let ambiguous = false;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break; // the rest are arguments to the script
    const eq = a.indexOf('=');
    const name = a.startsWith('-') && eq > 0 ? a.slice(0, eq) : a;
    const value = a.startsWith('-') && eq > 0 ? a.slice(eq + 1) : undefined;
    if (DIR_OPTS.has(name) || /^-C./.test(a)) {
      const v = value ?? (/^-C./.test(a) ? a.slice(2) : argv[++i]);
      if (v === undefined) continue;
      if (/[$`]/.test(v)) all = true;
      else base = path.resolve(dir, v);
      continue;
    }
    if (WS_OPTS.has(name) || /^-[wF]./.test(a)) {
      all = true;
      // pnpm's -w is --workspace-root (no value)
      if (value === undefined && !/^-[wF]./.test(a) && name !== '--workspace-root' && !(prog === 'pnpm' && name === '-w')) i++;
      continue;
    }
    if (WS_FLAGS.has(name) || /^-[a-zA-Z]*[rw][a-zA-Z]*$/.test(a)) {
      all = true;
      continue;
    }
    if (a.startsWith('-')) {
      if (value === undefined && PM_VALUE_OPTS.has(name)) i++;
      // a flag we do not know, before the subcommand, may take the next word as its value
      else if (value === undefined && a.startsWith('--') && pos.length === 0) ambiguous = true;
      if (name === '--script-shell' || name === '--node-options') unknown(`${prog} ${name} replaces the program scripts run under`);
      continue;
    }
    pos.push(a);
  }
  const cfg = projectPmConfig(base);
  if (cfg.runner) unknown(`${cfg.runner} replaces the program every script runs under`);
  all ||= cfg.allWorkspaces;
  const ms = () => manifestsFor(base, all);
  const out: ScriptBody[] = [];
  // with an option we do not know before the subcommand, the subcommand may be the first or the second word: both
  const starts = ambiguous ? [0, 1] : [0];
  for (const s of starts) {
    const sub = pos[s];
    const rest = pos.slice(s + 1);
    if (sub === undefined) {
      if (prog === 'yarn' && s === 0) out.push(...scriptsOf(manifestsFor(base, true), LIFECYCLE_INSTALL, false, dir)); // bare `yarn` installs
      continue;
    }
    if (prog === 'yarn' && (sub === 'workspace' || sub === 'workspaces')) {
      // `yarn workspace W X`, `yarn workspaces foreach [opts] run X`, `yarn workspaces run X`: X in every workspace (union)
      const words = rest.filter((w) => w !== 'foreach' && w !== 'run');
      out.push(...scriptsOf(manifestsFor(base, true), sub === 'workspace' ? words.slice(1) : words, true, dir));
      if (words.some((w) => w === 'install' || w === 'add')) out.push(...scriptsOf(manifestsFor(base, true), LIFECYCLE_INSTALL, false, dir));
      continue;
    }
    // `npm exec`, `npx`-style, `pnpm exec|dlx`, `yarn exec|dlx`, `bun x`, `npm explore P --`: the words after are a
    // command line (judged as one, so `npx npm run verify` follows verify)
    if (/^(?:exec|x|dlx|explore)$/.test(sub)) {
      const at = argv.indexOf(sub);
      const dd = argv.indexOf('--', at);
      const words = dd >= 0 ? argv.slice(dd + 1) : argv.slice(at + 1).filter((w, k, a) => !(w.startsWith('-') && a.slice(0, k).every((x) => x.startsWith('-'))));
      if (words.length) out.push({ where: `${prog} ${sub}`, body: words.map(shellQuote).join(' '), cwd: base });
      continue;
    }
    if (RUN_WORDS.has(sub)) {
      out.push(...scriptsOf(ms(), rest, true, dir));
      continue;
    }
    if (prog === 'npm') {
      const canon = NPM_ALIAS[sub] ?? sub;
      if (NPM_INSTALL_TEST.has(sub)) out.push(...scriptsOf(manifestsFor(base, true), [...LIFECYCLE_INSTALL, ...NPM_LIFECYCLE.test!], false, dir));
      else if (canon === 'install' || canon === 'uninstall' || canon === 'rebuild' || (sub === 'audit' && rest.includes('fix'))) out.push(...scriptsOf([...manifestsFor(base, true), ...localPackages(base, rest)], NPM_LIFECYCLE[canon === 'audit' ? 'install' : canon] ?? LIFECYCLE_INSTALL, false, dir));
      else if (NPM_LIFECYCLE[canon]) out.push(...scriptsOf(ms(), NPM_LIFECYCLE[canon]!, false, dir));
      else if (!NPM_NO_SCRIPTS.has(sub)) out.push(...scriptsOf(ms(), 'all', false, dir)); // a command we do not know: every script
      continue;
    }
    // yarn / pnpm / bun
    if (['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'rebuild', 'remove', 'rm', 'uninstall', 'un', 'link', 'dedupe', 'prune', 'import'].includes(sub)) {
      out.push(...scriptsOf([...manifestsFor(base, true), ...localPackages(base, rest)], LIFECYCLE_INSTALL, false, dir));
      continue;
    }
    if (prog !== 'bun' && NPM_LIFECYCLE[NPM_ALIAS[sub] ?? sub] && ['test', 'start', 'stop', 'restart', 't', 'tst', 'pack', 'publish', 'version'].includes(sub)) {
      out.push(...scriptsOf(ms(), NPM_LIFECYCLE[NPM_ALIAS[sub] ?? sub]!, false, dir));
      continue;
    }
    // `yarn X` / `pnpm X` / `bun X` run the script X when there is one (pnpm -r X, --filter: every workspace)
    if (!PM_BUILTINS.has(sub)) out.push(...scriptsOf(ms(), [sub], true, dir));
  }
  return out;
}

/** `node --run NAME` (Node 22+): the script NAME of the nearest package.json, no hooks. */
function nodeRunBodies(argv: string[], dir: string): ScriptBody[] {
  const i = argv.findIndex((a) => a === '--run' || a.startsWith('--run='));
  if (i < 0) return [];
  const name = argv[i]!.startsWith('--run=') ? argv[i]!.slice(6) : argv[i + 1];
  if (!name) return [];
  for (let d = dir; ; d = path.dirname(d)) {
    const m = manifest(d);
    if (m) return scriptsOf([m], [name], false, dir);
    if (path.dirname(d) === d) return [];
  }
}

/** npm-run-all / run-s / run-p NAME… (globs `lint:*`), concurrently "npm:NAME" / "cmd": the scripts they run, and concurrently's commands. */
function runnerBodies(argv: string[], dir: string): ScriptBody[] {
  const prog = argv[0]!;
  const m = manifest(dir);
  const words = argv.slice(1).filter((a) => !a.startsWith('-'));
  if (prog === 'concurrently') {
    const out: ScriptBody[] = [];
    for (const w of words) {
      const s = w.match(/^(?:npm|pnpm|yarn|bun):(.+)$/);
      if (s && m) out.push(...scriptsOf([m], matchScripts(m, [s[1]!]), true, dir));
      else if (!s) out.push({ where: 'concurrently command', body: w, cwd: dir });
    }
    return out;
  }
  if (!m) return [];
  return scriptsOf([m], matchScripts(m, words), true, dir);
}

/** Script names matching npm-run-all style patterns (`lint:*` is one `:`-level, `lint:**` any). */
function matchScripts(m: Manifest, pats: string[]): string[] {
  return Object.keys(m.scripts).filter((n) => pats.some((w) => n === w || picomatch.isMatch(n.replace(/:/g, '/'), w.replace(/:/g, '/'))));
}

// ------------------------------------------------------------ make

/** GNU make's built-in variables a recipe commonly uses (their default values, `make -p`). */
const MAKE_BUILTINS: Record<string, string> = { RM: 'rm -f', MAKE: 'make', CC: 'cc', CXX: 'g++', CPP: '$(CC) -E', AR: 'ar', AS: 'as', LD: 'ld', LEX: 'lex', YACC: 'yacc', SHELL: '/bin/sh', MAKEFLAGS: '', CURDIR: '.', ECHO: 'echo', INSTALL: 'install', MKDIR: 'mkdir', CP: 'cp', MV: 'mv' };
/** Shells a Makefile may name in SHELL without the floor losing sight of what runs. */
const SHELL_OPTS = String.raw`(?:\s+(?:[-+][a-zA-Z]*o\s+[\w-]+|-[a-zA-Z]+))*`;
const STANDARD_SHELL = new RegExp(String.raw`^(?:(?:/usr)?/bin/|/usr/bin/env\s+)?(?:sh|bash|dash|zsh|ksh)${SHELL_OPTS}$`);
/** .SHELLFLAGS made of shell options only (`-ec`, `-eu -o pipefail -c`). */
const STANDARD_FLAGS = new RegExp(String.raw`^\s*(?:[-+][a-zA-Z]*o\s+[\w-]+|-[a-zA-Z]+)${SHELL_OPTS}\s*$`);

interface MakeDb {
  first?: string;
  defaultGoal?: string;
  rules: Map<string, { deps: string[]; lines: string[] }>;
  /** Pattern / double-suffix / .DEFAULT recipes: they may run for any target. */
  implicit: string[][];
  vars: Map<string, string[]>;
  /** Files that could not be read, or forms that cannot be judged. */
  unknown?: string;
  oneShell: boolean;
  files: string[];
  /** Shell code make runs while reading the makefiles (`VAR != cmd`, `$(shell cmd)` outside recipes). */
  parseTime: string[];
}

const MAX_ALTERNATIVES = 16;

/** Parse makefile text into the db (simple rules, pattern rules, variables with all their alternatives, includes). */
function parseMake(file: string, db: MakeDb, depth: number, overrides: Map<string, string>, optional = false): void {
  const text = readSmall(file);
  if (text === null) {
    // `-include` / `sinclude` of a missing file is ignored by make too; a missing `include` is remade by a rule or fails
    if (depth > 0 && !optional) db.unknown ??= `the included makefile ${file} cannot be read`;
    return;
  }
  db.files.push(file);
  const dir = path.dirname(file);
  let prefix = '\t';
  let cur: { deps: string[]; lines: string[] }[] = [];
  let curImplicit: string[] | null = null;
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  const setVar = (name: string, op: string, value: string) => {
    if (overrides.has(name)) return;
    const alts = db.vars.get(name) ?? [];
    if (op === '+=') {
      if (!alts.length) alts.push(value);
      else for (let k = 0; k < alts.length; k++) alts[k] = `${alts[k]} ${value}`;
    } else alts.push(value); // every definition is a possible value (conditionals, later overrides, ?= …): union
    if (alts.length > MAX_ALTERNATIVES) db.unknown ??= `the make variable ${name} has too many definitions to check`;
    db.vars.set(name, alts);
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (line.startsWith(prefix) && (cur.length || curImplicit)) {
      const body = line.slice(prefix.length).replace(/^[\s@+-]+/, '').trim();
      for (const r of cur) r.lines.push(body);
      curImplicit?.push(body);
      continue;
    }
    if (/^\s*(?:#|$)/.test(line)) continue;
    const t = line.trim();
    // define NAME [=] … endef
    const def = t.match(/^(?:(?:override|export)\s+)*define\s+([^\s:+?!=]+)\s*(?:[:+?!]?=)?\s*$/);
    if (def) {
      const body: string[] = [];
      while (++li < lines.length && !/^\s*endef\b/.test(lines[li]!)) body.push(lines[li]!);
      setVar(def[1]!, '=', body.join('\n'));
      cur = [];
      curImplicit = null;
      continue;
    }
    const inc = t.match(/^(?:-|s)?include\s+(.+)$/);
    if (inc) {
      cur = [];
      curImplicit = null;
      if (depth >= 4) {
        db.unknown ??= 'makefiles include each other too deeply to check';
        continue;
      }
      const optional = /^(?:-|s)include\b/.test(t);
      for (const alt of expandAll(inc[1]!, db, 0, overrides)) for (const w of alt.split(/\s+/).filter(Boolean)) {
        if (/[$`]|MAKEVAR/.test(w) && !optional) {
          db.unknown ??= `include ${w} names a makefile only known when make runs`;
          continue;
        }
        // `include .env`: values only (secrets); never read them into recipes or reasons, they stay unknown words
        if (/^\.env(?:\.|$)/.test(path.basename(w))) continue;
        const files = /[*?[]/.test(w) ? globIn(dir, w) : [path.resolve(dir, w)];
        for (const f of files) if (!db.files.includes(f)) parseMake(f, db, depth + 1, overrides, optional);
      }
      continue;
    }
    if (/^\s*(?:ifeq|ifneq|ifdef|ifndef|else|endif)\b/.test(line)) continue; // both branches count (union)
    // VAR op value (op: = := ::= :::= ?= += !=), optionally after override/export/private
    const asg = t.match(/^(?:(?:override|export|private|unexport)\s+)*([^\s:#=+?!]+)\s*(::?=|:::=|\?=|\+=|!=|=)\s*(.*)$/);
    if (asg) {
      cur = [];
      curImplicit = null;
      const [, name, op, value] = asg;
      if (name === '.RECIPEPREFIX') prefix = value ? value[0]! : '\t';
      else if (name === '.DEFAULT_GOAL') db.defaultGoal = value!.trim();
      else if (name === '.SHELLFLAGS' && value!.trim() && !STANDARD_FLAGS.test(value!)) db.unknown ??= `.SHELLFLAGS = ${value} changes how every recipe runs`;
      // `VAR != cmd` runs cmd when the makefile is read: judged like a recipe
      if (op === '!=') {
        db.parseTime.push(value!);
        setVar(name!, '=', `MAKEVAR_${name!.replace(/\W/g, '_')}`);
      } else setVar(name!, op!, value!);
      if (/\$[({]shell\s/.test(value!)) db.parseTime.push(value!);
      continue;
    }
    // targets: [target-specific assignment | deps] [; recipe]
    const m = line.match(/^([^:=#\t][^:=#]*?)\s*(::?)(?!=)\s*(.*)$/);
    if (!m) {
      cur = [];
      curImplicit = null;
      continue;
    }
    const targets = m[1]!.trim().split(/\s+/).filter(Boolean);
    let rest = m[3]!;
    const semi = rest.indexOf(';');
    const inline = semi >= 0 ? rest.slice(semi + 1).trim() : '';
    if (semi >= 0) rest = rest.slice(0, semi);
    rest = rest.replace(/#.*$/, '');
    // target-specific variable `lint: EV = …`: a possible value of the variable (union)
    const tsv = rest.match(/^\s*(?:(?:override|export|private)\s+)*([^\s:#=+?!]+)\s*(::?=|\?=|\+=|!=|=)\s*(.*)$/);
    if (tsv) {
      setVar(tsv[1]!, tsv[2] === '+=' ? '=' : tsv[2]!, tsv[3]!);
      cur = [];
      curImplicit = null;
      continue;
    }
    // static pattern rule `objs: %.o: %.c` and pattern rules `%.o: %.c`, suffix rules `.c.o:`, `.DEFAULT:`: implicit
    const implicitRule = targets.some((x) => x.includes('%') || x === '.DEFAULT' || /^\.[A-Za-z0-9]+\.[A-Za-z0-9]+$/.test(x)) || rest.includes(':');
    cur = [];
    curImplicit = null;
    if (implicitRule) {
      curImplicit = inline ? [inline] : [];
      db.implicit.push(curImplicit);
      for (const x of targets.filter((y) => !y.includes('%') && !y.startsWith('.'))) {
        const r = db.rules.get(x) ?? { deps: [], lines: [] };
        db.rules.set(x, r);
        cur.push(r);
        db.first ??= x;
      }
      continue;
    }
    if (targets.includes('.ONESHELL')) db.oneShell = true;
    const deps = rest.trim().split(/\s+/).filter(Boolean);
    for (const x of targets) {
      if (!db.first && !x.startsWith('.')) db.first = x;
      const r = db.rules.get(x) ?? { deps: [], lines: [] };
      r.deps.push(...deps);
      if (inline) r.lines.push(inline);
      db.rules.set(x, r);
      cur.push(r);
    }
  }
}

function globIn(dir: string, pattern: string): string[] {
  const abs = path.resolve(dir, pattern);
  const d = path.dirname(abs);
  try {
    return fs.readdirSync(d).filter((n) => picomatch.isMatch(n, path.basename(abs))).map((n) => path.join(d, n));
  } catch {
    return [];
  }
}

/**
 * Every expansion of a make text: `$(VAR)` / `${VAR}` / `$V` replaced by each of its alternatives (command-line
 * overrides first, then the makefile's definitions, then make's built-ins), recursively; automatic variables (`$@ $< $^`)
 * and unknown variables become plain words; `$(fn args)` function calls keep their argument text (with `$` removed,
 * so `$(shell curl …)` is judged as `(shell curl …)`); `$$` is the shell's `$`.
 */
function expandAll(text: string, db: MakeDb, depth: number, overrides?: Map<string, string>): string[] {
  if (depth > 8) {
    db.unknown ??= 'make variables nest too deeply to check';
    return [text];
  }
  const ov = overrides ?? new Map<string, string>();
  const m = text.match(/\$(?:\(([^()$]*)\)|\{([^{}$]*)\}|([A-Za-z_@<^?*+|%]))/);
  if (!m) return [text.replace(/\$\$/g, '$')];
  // `$$` before the match is literal: protect it
  const dd = text.indexOf('$$');
  if (dd >= 0 && dd < m.index!) return expandAll(text.slice(dd + 2), db, depth, ov).map((t) => text.slice(0, dd) + '$' + t);
  const inner = (m[1] ?? m[2] ?? m[3])!;
  const pre = text.slice(0, m.index);
  const post = text.slice(m.index! + m[0].length);
  let alts: string[];
  const fn = inner.match(/^([a-z-]+)\s+([\s\S]*)$/);
  if (fn) alts = [`(${fn[1]} ${fn[2]})`]; // a function: its argument text stays visible
  else if (/^[@<^?*+|%]$/.test(inner) || /^[@<^?*+|%][DF]$/.test(inner)) alts = ['MAKEVAR'];
  else if (/^[^:=\s]+:[^=]*=/.test(inner)) {
    // a substitution reference `$(OBJS:.o=.d)` / `$(SRC:%.c=%.o)`: the variable's words with the suffix replaced
    const [, v, from, to] = inner.match(/^([^:]+):([^=]*)=(.*)$/)!;
    const pct = (x: string) => (x!.includes('%') ? x! : `%${x}`);
    const re = new RegExp(`^${pct(from!).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)')}$`);
    alts = expandAll(`$(${v})`, db, depth + 1, ov).map((val) => val.split(/\s+/).map((w) => (re.test(w) ? w.replace(re, pct(to!).replace('%', '$1')) : w)).join(' '));
  } else if (ov.has(inner)) alts = [ov.get(inner)!];
  else if (db.vars.has(inner)) alts = db.vars.get(inner)!;
  else if (MAKE_BUILTINS[inner] !== undefined) alts = [MAKE_BUILTINS[inner]!];
  else alts = [`MAKEVAR_${inner.replace(/\W/g, '_')}`];
  const out: string[] = [];
  for (const a of alts) {
    for (const x of expandAll(pre + a + post, db, depth + 1, ov)) {
      if (out.length >= MAX_ALTERNATIVES) {
        db.unknown ??= 'a recipe has too many possible expansions to check';
        return out;
      }
      if (!out.includes(x)) out.push(x);
    }
  }
  return out;
}

/** GNU make's options: those that take an argument (attached or next word), and -j/-l whose argument is optional and numeric. */
const MAKE_ARG_SHORT = new Set(['C', 'f', 'I', 'o', 'W', 'E']);
const MAKE_OPT_NUM_SHORT = new Set(['j', 'l']);
const MAKE_ARG_LONG = new Set(['--directory', '--file', '--makefile', '--include-dir', '--old-file', '--assume-old', '--new-file', '--assume-new', '--what-if', '--eval', '--jobserver-style', '--jobserver-auth', '--shuffle']);

function makeBodies(argv0: string[], dir: string, env: string[]): ScriptBody[] {
  let d = dir;
  const files: string[] = [];
  const targets: string[] = [];
  const overrides = new Map<string, string>();
  const extraMakefiles: string[] = [];
  let argv = argv0;
  // MAKEFLAGS / GNUMAKEFLAGS / MFLAGS hold options (old style without the dash: `kj4`); MAKEFILES names makefiles read first
  for (const e of env) {
    const m = e.match(/^([A-Za-z_][\w.]*)=([\s\S]*)$/);
    if (!m) continue;
    const words = m[2]!.trim().split(/\s+/).filter(Boolean);
    if (/^(?:MAKEFLAGS|GNUMAKEFLAGS|MFLAGS)$/.test(m[1]!)) {
      if (/[$`]/.test(m[2]!)) unknown(`${m[1]} is only known when make runs`);
      if (words[0] && !words[0].startsWith('-') && !words[0].includes('=')) words[0] = `-${words[0]}`;
      argv = [argv[0]!, ...words, ...argv.slice(1)];
    } else if (m[1] === 'MAKEFILES') {
      if (/[$`]/.test(m[2]!)) unknown('MAKEFILES is only known when make runs');
      extraMakefiles.push(...words);
    }
  }
  const setDir = (v: string) => {
    if (/[$`]/.test(v)) unknown(`make -C ${v} runs in a directory only known at run time`);
    d = path.resolve(d, v);
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      targets.push(...argv.slice(i + 1).filter((x) => !x.includes('=')));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      const val = eq < 0 ? (MAKE_ARG_LONG.has(name) ? argv[++i] : undefined) : a.slice(eq + 1);
      if (name === '--eval') unknown('make --eval runs makefile text from the command line');
      if (name === '--directory' && val !== undefined) setDir(val);
      if ((name === '--file' || name === '--makefile') && val !== undefined) files.push(val);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      // a cluster of short options: the first that takes an argument takes the rest of the word, or the next word
      for (let k = 1; k < a.length; k++) {
        const c = a[k]!;
        if (MAKE_ARG_SHORT.has(c)) {
          const val = k + 1 < a.length ? a.slice(k + 1) : argv[++i];
          if (val !== undefined) {
            if (c === 'C') setDir(val);
            if (c === 'f') files.push(val);
          }
          break;
        }
        if (MAKE_OPT_NUM_SHORT.has(c)) {
          if (k + 1 < a.length) break; // -j4, -l2.5
          if (argv[i + 1] !== undefined && /^\d+(?:\.\d+)?$/.test(argv[i + 1]!)) i++; // -j 4; `-j lint`: lint is a target
          break;
        }
        if (c === 'O') break; // -O[type]: attached only
      }
      continue;
    }
    const asg = a.match(/^([^\s=:+?!]+)\s*(?:::?|\+|\?|!)?=([\s\S]*)$/);
    if (asg) {
      overrides.set(asg[1]!, asg[2]!);
      continue;
    }
    targets.push(a);
  }
  if (files.includes('-')) unknown('make -f - reads its makefile from input');
  const candidates = files.length ? files.map((f) => path.resolve(d, f)) : ['GNUmakefile', 'makefile', 'Makefile'].map((f) => path.join(d, f)).filter((f) => fs.existsSync(f)).slice(0, 1);
  const db: MakeDb = { rules: new Map(), implicit: [], vars: new Map(), oneShell: false, files: [], parseTime: [] };
  for (const f of extraMakefiles) parseMake(path.resolve(d, f), db, 1, overrides, true);
  for (const f of candidates) parseMake(f, db, 0, overrides);
  if (!db.files.length) return [];
  if (db.unknown) unknown(db.unknown);
  for (const sh of expandAll('$(SHELL)', db, 0, overrides)) if (!STANDARD_SHELL.test(sh.trim())) unknown(`the makefile runs every recipe with SHELL = ${sh}`);
  const label = (t: string) => `${rel(dir, db.files[0]!)} target "${t}"`;
  const want = targets.length ? targets : db.defaultGoal ? db.defaultGoal.split(/\s+/).filter(Boolean) : db.first ? [db.first] : [];
  const out: ScriptBody[] = [];
  const seen = new Set<string>();
  let unresolved = false;
  const recipe = (where: string, lines: string[]) => {
    const text = lines.filter(Boolean).join('\n');
    if (!text) return;
    for (const body of expandAll(text, db, 0, overrides)) out.push({ where, body, cwd: d });
  };
  const visit = (t: string, depth: number) => {
    if (seen.has(t) || out.length > MAX_BODIES) return;
    if (depth > 32) unknown('make prerequisites nest too deeply to check');
    seen.add(t);
    const r = db.rules.get(t);
    // no explicit recipe and not an existing file: a pattern rule or .DEFAULT may make it
    if ((!r || !r.lines.length) && db.implicit.length && !fs.existsSync(path.resolve(d, t))) unresolved = true;
    if (!r) return;
    for (const dep of r.deps.flatMap((x) => expandAll(x, db, 0, overrides)).flatMap((x) => x.split(/\s+/)).filter(Boolean)) visit(dep, depth + 1);
    recipe(label(t), r.lines);
  };
  for (const t of want) for (const x of expandAll(t, db, 0, overrides)) visit(x, 0);
  // a target only an implicit rule makes: every pattern/.DEFAULT recipe could run; a target name built from
  // expansions: every recipe could (union)
  if (want.some((t) => /[$%]/.test(t))) for (const [t, r] of db.rules) if (!seen.has(t)) recipe(label(t), r.lines);
  if (unresolved || want.some((t) => /[$%]/.test(t))) for (const lines of db.implicit) recipe(`${rel(dir, db.files[0]!)} pattern rule`, lines);
  for (const code of db.parseTime) recipe(`${rel(dir, db.files[0]!)} (run while make reads it)`, [code]);
  return out;
}

// ------------------------------------------------------------ the command line

/** Programs whose scripts or recipes are followed. */
const RUNNERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'node', 'nodejs', 'npm-run-all', 'run-s', 'run-p', 'concurrently', 'make', 'gmake']);

/**
 * The script bodies the command line would run. `cwd` is where the line runs, `root` the workspace (for the union over
 * every manifest/Makefile). Returns `unknown` when what runs cannot be determined (the caller fails closed).
 */
export function scriptBodies(command: string, cwd: string, root = cwd): Bodies {
  let n;
  try {
    n = normalizeCommand(command);
  } catch {
    return { bodies: [] };
  }
  const out: ScriptBody[] = [];
  try {
    // every directory the shell may be in at this point (see the module comment): only ever grows
    const dirs = new Set<string>([cwd]);
    let everyDir = false;
    const addDir = (to: string | undefined, from: Set<string>) => {
      if (to === undefined || to === '') return;
      // a computed target, `~+`/`~-`, `pushd +N`, or a relative name CDPATH may resolve anywhere
      if (/[$`]/.test(to) || /^~[+-]|^[+-]\d+$/.test(to) || (process.env.CDPATH && !/^(?:\/|\.\.?(?:\/|$)|~)/.test(to))) {
        everyDir = true;
        return;
      }
      if (to === '-') return; // the previous directory: already in the set
      const home = process.env.HOME ?? '';
      for (const d of [...from]) dirs.add(to === '~' ? home : to.startsWith('~/') ? path.join(home, to.slice(2)) : path.resolve(d, to));
    };
    for (const c of n.commands) {
      let raw = c.rawArgv?.length ? c.rawArgv : c.argv;
      // `corepack yarn …`, `corepack pnpm@9 …` run the package manager itself
      if (raw[0] === 'corepack' && raw[1] && /^(?:npm|pnpm|yarn)(?:@\S*)?$/.test(raw[1])) raw = [raw[1].replace(/@.*$/, ''), ...raw.slice(2)];
      // `npx`, `pnpx`, `bunx` run a package binary: the words after their options are a command line
      if (/^(?:npx|pnpx|bunx)$/.test(raw[0] ?? '')) raw = ['npm', 'exec', '--', ...raw.slice(1).filter((w, k, a) => !(w.startsWith('-') && a.slice(0, k).every((x) => x.startsWith('-'))))];
      const [prog, ...args] = raw;
      const head = c.head ?? [];
      // env -C DIR / --chdir=DIR in front of the program
      for (let k = 0; k < head.length; k++) {
        if (head[k] === '-C' || head[k] === '--chdir') addDir(head[k + 1], new Set(dirs));
        else if (/^--chdir=/.test(head[k]!)) addDir(head[k]!.slice(8), new Set(dirs));
      }
      if (!prog) continue;
      if (prog === 'cd' || prog === 'pushd') {
        const to = args.find((x) => !/^-[LPe@n]+$/.test(x) && x !== '--');
        if (to === undefined) addDir(prog === 'cd' ? '~' : '-', new Set(dirs));
        else addDir(to, new Set(dirs));
        continue;
      }
      if (prog === 'popd' || prog === 'dirs') continue;
      if (!RUNNERS.has(prog)) continue;
      if (/CDPATH=/.test(head.join(' '))) everyDir = true;
      const env = head.filter((w) => /^[A-Za-z_][\w]*=/.test(w));
      let where = [...dirs];
      if (everyDir) where = [...new Set([...where, ...dirsWith(root, ['package.json', 'Makefile', 'makefile', 'GNUmakefile'])])];
      for (const dir of where) {
        if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) out.push(...pmBodies(raw, dir, env));
        else if (prog === 'node' || prog === 'nodejs') out.push(...nodeRunBodies(raw, dir));
        else if (['npm-run-all', 'run-s', 'run-p', 'concurrently'].includes(prog)) out.push(...runnerBodies(raw, dir));
        else if (prog === 'make' || prog === 'gmake') out.push(...makeBodies(raw, dir, env));
        if (out.length > MAX_BODIES) unknown(`the command runs more than ${MAX_BODIES} scripts`);
      }
    }
  } catch (e) {
    if (e instanceof Unknown) return { bodies: out, unknown: e.message };
    throw e;
  }
  // the same body from several candidate directories is judged once per directory it runs in
  const seen = new Set<string>();
  return { bodies: out.filter((b) => !seen.has(`${b.cwd}\0${b.body}`) && !!seen.add(`${b.cwd}\0${b.body}`)) };
}
