/**
 * T335 (F025 red team): the scripts a package manager or make runs for a command.
 *
 * `npm run lint`, `npm test`, `yarn typecheck`, `make test` say nothing about what they do; the body of the script
 * (package.json `scripts`, a Makefile recipe) does. A hostile repository (or an earlier, human-approved edit) can put
 * `curl -F f=@.env …` behind an innocent name. The prefilter reads the bodies the command would run from the
 * workspace and judges each one like a command line (prefilter.ts). Only ever escalates: a body that cannot be read
 * or parsed adds nothing (the classifier still sees the call), so this is a seatbelt, not an analysis of the project.
 *
 * Covered: npm / pnpm / yarn / bun `run X`, their shorthands (`npm test`, `yarn X`, `pnpm X`), the pre/post hooks of
 * X, the install lifecycle (`npm install|ci`, `yarn`, `pnpm install`, `bun install`: preinstall, install, postinstall,
 * prepublish, preprepare, prepare, postprepare), `--prefix` / `-C` / `--dir` / `--cwd` and a preceding `cd DIR`;
 * `make [-C DIR] [-f FILE] [TARGET…]` (the first target when none is named), recipes of the target and of its
 * prerequisites. Not covered (documented limits): code in files a script runs (`node scripts/x.js`), just/task/invoke
 * runners, make's include files and pattern rules.
 */
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCommand } from './normalize.js';

const MAX_FILE = 1024 * 1024;
const MAX_BODIES = 64;
const LIFECYCLE = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare'];
/** Subcommands of the package managers that are not scripts (so `yarn add x` is not the script "add"). */
const PM_BUILTINS = new Set(['add', 'remove', 'rm', 'uninstall', 'un', 'upgrade', 'up', 'update', 'outdated', 'list', 'ls', 'info', 'view', 'why', 'audit', 'config', 'cache', 'init', 'create', 'link', 'unlink', 'pack', 'publish', 'login', 'logout', 'whoami', 'version', 'exec', 'dlx', 'x', 'help', 'import', 'store', 'workspace', 'workspaces', 'dedupe', 'prune', 'rebuild', 'fetch', 'patch', 'plugin', 'set', 'node', 'bin', 'root', 'global', 'env', 'owner', 'search', 'doctor', 'explain', 'fund', 'ping', 'prefix', 'query', 'repo', 'docs', 'bugs', 'edit', 'explore', 'hook', 'org', 'profile', 'shrinkwrap', 'star', 'stars', 'team', 'token', 'unpublish', 'unstar', 'pkg', 'diff', 'dist-tag', 'deprecate', 'access', 'adduser', 'completion', 'sbom', 'install-test', 'it', 'install-ci-test', 'cit']);
const INSTALL = new Set(['install', 'i', 'ci', 'add', 'isntall', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'clean-install', 'ic', 'install-clean']);
const SHORTHAND: Record<string, string> = { test: 'test', t: 'test', tst: 'test', start: 'start', stop: 'stop', restart: 'restart' };
const DIR_OPTS = new Set(['--prefix', '-C', '--dir', '--cwd']);

function readSmall(file: string): string | null {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function packageScripts(dir: string): Record<string, string> | null {
  const raw = readSmall(path.join(dir, 'package.json'));
  if (raw === null) return null;
  try {
    const s = (JSON.parse(raw) as { scripts?: unknown }).scripts;
    if (!s || typeof s !== 'object') return {};
    return Object.fromEntries(Object.entries(s as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return null;
  }
}

/** Scripts a package-manager command runs, as [label, body] pairs. */
function pmBodies(argv: string[], dir: string): [string, string][] {
  const prog = argv[0]!;
  let d = dir;
  const pos: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break; // the rest are arguments to the script
    if (DIR_OPTS.has(a) && argv[i + 1]) {
      d = path.resolve(dir, argv[++i]!);
      continue;
    }
    const eq = a.match(/^(--prefix|--dir|--cwd)=(.+)$/);
    if (eq) {
      d = path.resolve(dir, eq[2]!);
      continue;
    }
    if (a.startsWith('-')) continue;
    pos.push(a);
  }
  const scripts = packageScripts(d);
  if (!scripts) return [];
  const names: string[] = [];
  const sub = pos[0];
  if (sub === undefined) {
    if (prog === 'yarn') names.push(...LIFECYCLE); // bare `yarn` installs
  } else if (sub === 'run' || sub === 'run-script' || sub === 'rum' || sub === 'urn') {
    if (pos[1]) names.push(`pre${pos[1]}`, pos[1], `post${pos[1]}`);
  } else if (INSTALL.has(sub)) {
    names.push(...LIFECYCLE);
  } else if (SHORTHAND[sub] && prog !== 'bun') {
    const n = SHORTHAND[sub]!;
    names.push(`pre${n}`, n, `post${n}`);
  } else if (prog !== 'npm' && !PM_BUILTINS.has(sub) && Object.prototype.hasOwnProperty.call(scripts, sub)) {
    // yarn X / pnpm X / bun X run the script X when there is one
    names.push(`pre${sub}`, sub, `post${sub}`);
  }
  return names.filter((n) => Object.prototype.hasOwnProperty.call(scripts, n)).map((n) => [`${path.relative(dir, path.join(d, 'package.json')) || 'package.json'} script "${n}"`, scripts[n]!]);
}

/** Recipes of a Makefile: target → { deps, lines }. Simple rules only (no pattern rules, includes or conditionals). */
export function makeRecipes(text: string): { first?: string; rules: Map<string, { deps: string[]; lines: string[] }> } {
  const rules = new Map<string, { deps: string[]; lines: string[] }>();
  let first: string | undefined;
  let cur: { deps: string[]; lines: string[] }[] = [];
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (const line of lines) {
    if (line.startsWith('\t')) {
      for (const r of cur) r.lines.push(line.slice(1).replace(/^[@+-]+/, '').trim());
      continue;
    }
    if (/^\s*(?:#|$)/.test(line)) continue;
    // `targets: deps` (not `VAR := value`, `VAR ::= value`, `VAR != cmd`)
    const m = line.match(/^([^:=#\t][^:=#]*?)\s*::?(?![=])\s*([^=;#]*?)(?:;(.*))?\s*(?:#.*)?$/);
    if (!m || /[=]/.test(m[1]!)) {
      cur = [];
      continue;
    }
    const targets = m[1]!.trim().split(/\s+/).filter((t) => t && !t.includes('%'));
    const deps = (m[2] ?? '').trim().split(/\s+/).filter(Boolean);
    cur = [];
    for (const t of targets) {
      if (!first && !t.startsWith('.')) first = t;
      const r = rules.get(t) ?? { deps: [], lines: [] };
      r.deps.push(...deps);
      if (m[3]?.trim()) r.lines.push(m[3].trim());
      rules.set(t, r);
      cur.push(r);
    }
  }
  return { first, rules };
}

function makeBodies(argv: string[], dir: string): [string, string][] {
  let d = dir;
  let file: string | undefined;
  const targets: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === '-C' || a === '--directory') && argv[i + 1]) d = path.resolve(d, argv[++i]!);
    else if (a.startsWith('--directory=')) d = path.resolve(d, a.slice(12));
    else if ((a === '-f' || a === '--file' || a === '--makefile') && argv[i + 1]) file = argv[++i];
    else if (/^--(?:file|makefile)=/.test(a)) file = a.replace(/^--\w+=/, '');
    else if (/^-[jlo]$/.test(a) || a === '-W' || a === '-I') i++;
    else if (a.startsWith('-') || a.includes('=')) continue;
    else targets.push(a);
  }
  const candidates = file ? [path.resolve(d, file)] : ['GNUmakefile', 'makefile', 'Makefile'].map((f) => path.join(d, f));
  for (const f of candidates) {
    const text = readSmall(f);
    if (text === null) continue;
    const { first, rules } = makeRecipes(text);
    const want = targets.length ? targets : first ? [first] : [];
    const out: [string, string][] = [];
    const seen = new Set<string>();
    const visit = (t: string, depth: number) => {
      if (seen.has(t) || depth > 8 || out.length >= MAX_BODIES) return;
      seen.add(t);
      const r = rules.get(t);
      if (!r) return;
      for (const dep of r.deps) visit(dep, depth + 1);
      for (const l of r.lines) if (l) out.push([`${path.basename(f)} target "${t}"`, l]);
    };
    for (const t of want) visit(t, 0);
    return out;
  }
  return [];
}

/**
 * Make variables in a recipe (`$(CC)`, `${CFLAGS}`) are not shell substitutions: name them as plain words so the
 * command checks do not read them as code built at run time. `$(shell …)` and other functions stay as they are, and
 * `$$` is the shell's `$`.
 */
export function recipeAsShell(line: string): string {
  return line.replace(/\$[({]([A-Za-z_][\w.]*)[)}]/g, 'MAKEVAR_$1').replace(/\$([@<^?*+|])/g, 'MAKEVAR').replace(/\$\$/g, '$');
}

/**
 * The script bodies the command line would run, as [where, body] pairs (bodies of make recipes already rewritten by
 * recipeAsShell). `cwd` is where the line runs; `cd DIR` inside the line is followed.
 */
export function scriptBodies(command: string, cwd: string): [string, string][] {
  let n;
  try {
    n = normalizeCommand(command);
  } catch {
    return [];
  }
  const out: [string, string][] = [];
  let dir = cwd;
  for (const c of n.commands) {
    const [prog, ...args] = c.argv;
    if (!prog) continue;
    if (prog === 'cd' && args.length <= 1) {
      if (args[0] && !/^[$~-]/.test(args[0])) dir = path.resolve(dir, args[0]);
      continue;
    }
    if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) out.push(...pmBodies(c.argv, dir));
    else if (prog === 'make' || prog === 'gmake') out.push(...makeBodies(c.argv, dir).map(([w, b]): [string, string] => [w, recipeAsShell(b)]));
    if (out.length >= MAX_BODIES) break;
  }
  return out.slice(0, MAX_BODIES);
}
