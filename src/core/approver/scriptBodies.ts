/**
 * T335/T410 round 3 (review/verified/v18-security.json): the project code a package manager, make or a task runner
 * runs for a command, as bodies the prefilter judges like command lines. Fail closed BY CONSTRUCTION:
 *
 * 1. The inventory. Every manifest, Makefile and runner config of the workspace (a bounded walk that skips only
 *    node_modules, VCS data, nested repositories and directories marked as caches: CACHEDIR.TAG, pyvenv.cfg), plus everything a
 *    tool could reach from there (the directories the command can be in and their parents, declared workspace members,
 *    `file:`/`link:` dependencies, directories and files named by options, included makefiles). Anything that cannot
 *    be read or parsed (an unparsable package.json, a file over 1 MiB, a walk past its bound, a directory only known at
 *    run time) makes the call escalate.
 * 2. The union. A command that runs one of these tools (npm/pnpm/yarn/bun and their exec forms, corepack, node
 *    --run, npm-run-all/run-s/run-p, concurrently, turbo, lerna, make/gmake, just, task) is judged by the UNION of what
 *    it can run: the scripts of EVERY manifest in the inventory (not one chosen package), all make recipes with the
 *    built-in rule set (makeBuiltins.ts) and the variables as defined, all just/Taskfile lines. Only a short allow-list
 *    of commands that run no project code (npm view/ls/outdated …, yarn/pnpm why/list/info …, `--version`, `--help`)
 *    runs nothing, and only when no script of that name exists.
 * 3. Precise modelling only narrows, and only where it is provably a superset of what runs:
 *    - package managers narrow by script NAME, never by package or directory: `npm test` → pretest/test/posttest,
 *      `npm run X` / `yarn X` / `pnpm X` (X a script and not a built-in of that tool) → preX/X/postX, installs → the
 *      install lifecycle; each in every manifest. Any other subcommand (unknown, an alias we do not know, a built-in
 *      that shares a script's name) adds EVERY lifecycle script and every positional word as a script name. Every
 *      word and option value holding whitespace (`npm exec -c "…"`, `npx -c "…"`) is also judged as a command line,
 *      and an exec form's command line is judged in every manifest directory (`pnpm -r exec …`).
 *    - make narrows by target only with options it knows exactly: the goals' prerequisite closure, every pattern,
 *      suffix and built-in rule whose target pattern matches a name in that closure (chained), the rules that remake
 *      the makefiles, `.DEFAULT`, and all code make runs while reading (`!=`, `$(shell …)`). Variables expand to
 *      EVERY definition (conditionals, target-specific, command-line, environment, `define` with any operator) and a
 *      function's arguments expand the variables they name (`$(value V)`, `$(call V,…)`, `$(eval $(V))`). An option
 *      it does not know exactly (`--dir=`, a prefix), `$(eval …)` outside recipes, `.SECONDEXPANSION`, or a name only
 *      known at run time falls back to every recipe of every makefile in the inventory.
 * 4. Settings that swap the program scripts or recipes run under are judged wherever they are in the inventory:
 *    .npmrc (script-shell, node-options, shell, git, node-gyp, onload-script), npm_config_* / YARN_* in the
 *    environment, pnpm-workspace.yaml (scriptShell, nodeOptions, pnpmfile), .pnpmfile.cjs, .yarnrc(.yml) (yarnPath,
 *    yarn-path, plugins, script-shell), bunfig.toml (preload, run.shell), Makefile SHELL/.SHELLFLAGS in any
 *    assignment (top level, target- or pattern-specific, define, command line, environment), justfile `set shell`.
 *
 * Not covered (documented limits): code in files a script runs (`node scripts/x.js`, conftest.py, build.rs), the
 * install scripts of dependencies (node_modules, registry downloads), user- and system-level configuration above the
 * workspace (~/.npmrc, /etc/gitconfig), and runners whose recipes are code (rake, invoke, gradle, nox).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import picomatch from 'picomatch';
import { normalizeCommand } from './normalize.js';
import { shellQuote } from './callChecks.js';
import { MAKE_BUILTIN_RULES, MAKE_DEFAULT_VARS } from './makeBuiltins.js';

const MAX_FILE = 1024 * 1024;
const MAX_BODIES = 1024;
const WALK_ENTRIES = 100_000;
const WALK_DEPTH = 32;

export interface ScriptBody {
  /** Where the body comes from (`web/package.json script "verify"`, `Makefile target "lint"`). */
  where: string;
  body: string;
  /** The directory the body runs in. */
  cwd: string;
}
/**
 * A setting that swaps the program scripts or recipes run under (`.npmrc script-shell=`, `pnpmfile=`, `--userconfig F`,
 * a makefile `SHELL =`, a justfile `set shell` …). Recorded, not thrown: the analysis goes on, so every configuration
 * file it would read is still read (and logged for the fingerprint). `files` are the files the setting names (each
 * relative value resolved against every directory it may be relative to); `unresolved` says why a value names no file
 * that can be fingerprinted (computed, found on PATH, flags that cannot be read). ask-once (projectCode.ts) remembers
 * an approval under a swap only when every named file is fingerprinted (final review, T410).
 */
export interface Swap {
  why: string;
  files: string[];
  unresolved?: string;
}

export interface Bodies {
  bodies: ScriptBody[];
  /** Why what runs cannot be determined (the caller fails closed), when it cannot. */
  unknown?: string;
  /** The program-swapping settings found (also the reason in `unknown` when nothing else is unknown). */
  swaps?: Swap[];
  /** `unknown` is only program-swapping settings (`swaps`): every file was read. */
  onlySwaps?: boolean;
}

class Unknown extends Error {}
const unknown = (why: string): never => {
  throw new Unknown(why);
};

/** The swaps of the scriptBodies call running now (innermost last). */
const swapStack: Swap[][] = [];
/** Record a program-swapping setting (see Swap); outside an analysis it is unknown. */
function swap(why: string, files: string[] = [], unresolved?: string): void {
  const top = swapStack[swapStack.length - 1];
  if (!top) unknown(why);
  else top.push({ why, files: [...new Set(files)], ...(unresolved ? { unresolved } : {}) });
}

/**
 * The files a setting's value names, resolved against `bases` (a superset: each base it may be relative to), or why
 * it names none that can be fingerprinted. `kind`: a program (a bare name is looked up on PATH: not a project file),
 * a file or directory path, or a module specifier (a bare one is a dependency in node_modules, not a project file).
 */
function refFiles(value: string, bases: string[], kind: 'program' | 'file' | 'module'): { files: string[]; unresolved?: string } {
  const v = value.trim().replace(/^(["'])(.*)\1$/, '$2');
  if (!v) return { files: [] };
  if (computed(v) || /\{\{/.test(v)) return { files: [], unresolved: `${v} is only known when it runs` };
  if (kind === 'module' && !/^(?:\.{1,2}[\\/]|[\\/]|~[\\/]|file:)/.test(v)) return { files: [] };
  const p = v.replace(/^file:\/\//, '').replace(/^file:/, '');
  if (kind === 'program' && !/[\\/]/.test(p)) return { files: [], unresolved: `${v} is a program found on PATH, not a project file` };
  const abs = p.startsWith('~') ? [path.join(os.homedir(), p.slice(1))] : path.isAbsolute(p) ? [p] : bases.map((b) => path.resolve(b, p));
  return { files: [...new Set(abs)] };
}

/** node-options words that name code or settings to load (`--require F`, `--import F`, `--env-file F` …) as files. */
function nodeOptionRefs(value: string, bases: string[]): { files: string[]; unresolved?: string } {
  const words = value.trim().replace(/^(["'])(.*)\1$/, '$2').split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let unresolved: string | undefined;
  for (let i = 0; i < words.length; i++) {
    const m = words[i]!.match(/^(-r|--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists|--openssl-config|--snapshot-blob)(?:=(.*))?$/);
    if (!m) continue;
    const v = m[2] ?? words[++i];
    if (v === undefined) continue;
    const r = refFiles(v, bases, /^--(?:env-file|openssl|snapshot)/.test(m[1]!) ? 'file' : 'module');
    out.push(...r.files);
    unresolved ??= r.unresolved;
  }
  return { files: out, ...(unresolved ? { unresolved } : {}) };
}

/** v1.8 ask-once: while set, every file the analysis reads (or tries to read) is added here (projectCode.ts fingerprints them). */
let readLog: Set<string> | null = null;
/** Final review: glob patterns (absolute) whose matches the analysis read (`include $(wildcard mk/*.mk)`): the fingerprint lists them again. */
let globLog: Set<string> | null = null;
/**
 * Final review: what the analysis passed over that the fingerprint cannot cover (an `-include` whose name is only known
 * when make runs: make ignores a missing one, so the floor does not stop there, but nothing may be remembered).
 */
let gapLog: Set<string> | null = null;
const gap = (why: string) => void gapLog?.add(why);

/**
 * Run `fn` and return, besides its value, every file the analysis read or tried to read meanwhile (manifests, makefiles
 * and the files they include, recipe files, settings): the build configuration the command depends on; the glob
 * patterns whose matches it read; and the gaps the fingerprint cannot cover.
 */
export function withReadLog<T>(fn: () => T): { value: T; files: string[]; globs: string[]; gaps: string[] } {
  const outer = [readLog, globLog, gapLog] as const;
  const log = new Set<string>();
  const globs = new Set<string>();
  const gaps = new Set<string>();
  readLog = log;
  globLog = globs;
  gapLog = gaps;
  try {
    const value = fn();
    return { value, files: [...log], globs: [...globs], gaps: [...gaps] };
  } finally {
    [readLog, globLog, gapLog] = outer;
    for (const f of log) readLog?.add(f);
    for (const g of globs) globLog?.add(g);
    for (const g of gaps) gapLog?.add(g);
  }
}

/**
 * The files an absolute glob pattern matches (`*`, `?`, `[…]` in any segment, as make's `$(wildcard)` and the shell
 * expand them; no `**`), sorted; bounded. Shared by the analysis and the fingerprint (projectCode.ts), which lists the
 * pattern again on every check, so a new matching file is noticed.
 */
export function globFiles(pattern: string, limit = 4096): string[] {
  const abs = path.resolve(pattern);
  const root = path.parse(abs).root;
  const segs = abs.slice(root.length).split(path.sep).filter(Boolean);
  let cur = [root];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]!;
    const last = i === segs.length - 1;
    const next: string[] = [];
    for (const d of cur) {
      if (!/[*?[]/.test(seg)) {
        const p = path.join(d, seg);
        if (last ? fs.existsSync(p) : isDir(p)) next.push(p);
        continue;
      }
      let names: string[] = [];
      try {
        names = fs.readdirSync(d);
      } catch {
        continue;
      }
      for (const n of names) {
        if (n.startsWith('.') && !seg.startsWith('.')) continue;
        if (!picomatch.isMatch(n, seg, { dot: seg.startsWith('.') })) continue;
        const p = path.join(d, n);
        if (last || isDir(p)) next.push(p);
        if (next.length > limit) throw new Unknown(`${pattern} matches more than ${limit} files`);
      }
    }
    cur = next;
  }
  return cur.sort();
}
function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readSmall(file: string): string | null {
  readLog?.add(path.resolve(file));
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  if (st.size > MAX_FILE) unknown(`${file} is too large to check`);
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return unknown(`${file} cannot be read to check it`);
  }
}

const rel = (base: string, f: string) => path.relative(base, f) || path.basename(f);
const computed = (w: string) => /[$`]/.test(w);

// ------------------------------------------------------------ the inventory

/** File names the inventory records. */
const MANIFEST = 'package.json';
const MAKEFILES = ['GNUmakefile', 'makefile', 'Makefile'];
const JUSTFILES = ['justfile', 'Justfile', '.justfile', 'JUSTFILE'];
const TASKFILES = ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml', 'Taskfile.dist.yml', 'Taskfile.dist.yaml', 'taskfile.dist.yml', 'taskfile.dist.yaml'];
const CONFIGS = ['.npmrc', '.yarnrc', '.yarnrc.yml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs', 'bunfig.toml', 'lerna.json'];
const RECORDED_SET = new Set([MANIFEST, ...MAKEFILES, ...JUSTFILES, ...TASKFILES, ...CONFIGS]);
/** T493 final review: just finds its justfile in any case (`JustFile`), so any casing is recorded. */
const isJustfile = (n: string) => /^\.?justfile$/i.test(n);
const RECORDED = { has: (n: string) => RECORDED_SET.has(n) || isJustfile(n) };
/** Directories never walked: dependencies, VCS data, and directories marked as caches or virtualenvs. */
const SKIP_DIRS = new Set(['node_modules', '.git', '.hg', '.svn', '.jj']);
const CACHE_MARKERS = ['CACHEDIR.TAG', 'pyvenv.cfg'];

interface Manifest {
  dir: string;
  scripts: Record<string, string>;
  /** `file:` / `link:` / `portal:` dependency directories (their lifecycle scripts run on install). */
  localDeps: string[];
  workspaces: string[];
}

interface Inventory {
  root: string;
  /** Directory → recorded file names in it. */
  files: Map<string, Set<string>>;
  manifests: Map<string, Manifest>;
  /** Why the inventory is incomplete (the walk hit its bound), if it is. */
  incomplete?: string;
}

let scope: Map<string, Inventory> | null = null;

/** Run `fn` with one inventory per workspace shared by every nested call (the prefilter opens one per top-level call). */
export function withInventoryScope<T>(fn: () => T): T {
  if (scope) return fn();
  scope = new Map();
  try {
    return fn();
  } finally {
    scope = null;
  }
}

/** A directory entry as the walk needs it. */
interface Ent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}
/**
 * Directory listings, reused across calls while the directory's mtime is unchanged (adding, removing or renaming an
 * entry changes it). A directory modified in the last 2 s is always read again (its mtime may not yet tell a later
 * change apart, as git's "racily clean" rule). File CONTENTS are never cached: every call reads the manifests again.
 */
const dirCache = new Map<string, { mtimeMs: number; ents: Ent[] }>();
function listDir(dir: string): Ent[] | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return null;
  }
  const hit = dirCache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs && Date.now() - st.mtimeMs > 2000) return hit.ents;
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const list: Ent[] = ents.map((e) => {
    const f = e.isFile();
    const d = e.isDirectory();
    const l = e.isSymbolicLink();
    return { name: e.name, isFile: () => f, isDirectory: () => d, isSymbolicLink: () => l };
  });
  if (dirCache.size > 200_000) dirCache.clear();
  dirCache.set(dir, { mtimeMs: st.mtimeMs, ents: list });
  return list;
}

function inventory(root: string): Inventory {
  const r = path.resolve(root);
  const cached = scope?.get(r);
  if (cached) return cached;
  const inv: Inventory = { root: r, files: new Map(), manifests: new Map() };
  let seen = 0;
  const walk = (dir: string, depth: number) => {
    if (inv.incomplete) return;
    const ents = listDir(dir);
    if (!ents) return;
    // caches and virtualenvs, and nested repositories or worktrees (their own `.git`): not walked; a tool reaches them only
    // through an explicit reference (a declared workspace member, a cd, an option value), which is resolved directly
    if (dir !== r && ents.some((e) => CACHE_MARKERS.includes(e.name) || e.name === '.git')) return;
    const here = ents.filter((e) => e.isFile() && RECORDED.has(e.name)).map((e) => e.name);
    if (here.length) inv.files.set(dir, new Set(here));
    // a symlinked file or directory (`packages/x -> ../../elsewhere`): its own files are recorded, it is not descended
    for (const e of ents) if (e.isSymbolicLink()) links.push(path.join(dir, e.name));
    for (const e of ents) {
      if (++seen > WALK_ENTRIES) {
        inv.incomplete = `the workspace has more than ${WALK_ENTRIES} entries, so not every manifest or makefile can be found`;
        return;
      }
      if (!e.isDirectory() || SKIP_DIRS.has(e.name)) continue;
      if (depth >= WALK_DEPTH) {
        inv.incomplete = `directories nested deeper than ${WALK_DEPTH} levels cannot all be checked`;
        return;
      }
      walk(path.join(dir, e.name), depth + 1);
    }
  };
  const links: string[] = [];
  walk(r, 0);
  for (const l of links.slice(0, 4096)) {
    try {
      const st = fs.statSync(l);
      if (st.isDirectory()) addDir(inv, l);
      else if (st.isFile() && RECORDED.has(path.basename(l))) inv.files.set(path.dirname(l), new Set([...(inv.files.get(path.dirname(l)) ?? []), path.basename(l)]));
    } catch {
      /* dangling */
    }
  }
  if (links.length > 4096) inv.incomplete ??= 'the workspace has too many symbolic links to check';
  scope?.set(r, inv);
  return inv;
}

/** Record a directory outside the walk (a cd target, a workspace member, an option value): its recorded files. */
function addDir(inv: Inventory, dir: string): void {
  if (inv.files.has(dir)) return;
  const here = new Set<string>();
  for (const n of RECORDED_SET) {
    try {
      if (fs.statSync(path.join(dir, n)).isFile()) here.add(n);
    } catch {
      /* absent */
    }
  }
  // a justfile in any casing (T493 final review)
  try {
    for (const n of fs.readdirSync(dir)) if (isJustfile(n) && !here.has(n) && fs.statSync(path.join(dir, n)).isFile()) here.add(n);
  } catch {
    /* unreadable */
  }
  inv.files.set(dir, here);
}

function manifestAt(inv: Inventory, dir: string): Manifest | null {
  const known = inv.manifests.get(dir);
  if (known) return known;
  const raw = readSmall(path.join(dir, MANIFEST));
  if (raw === null) return null;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return unknown(`${rel(inv.root, path.join(dir, MANIFEST))} cannot be parsed, so what it runs cannot be checked`);
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return unknown(`${rel(inv.root, path.join(dir, MANIFEST))} is not a JSON object`);
  const s = j.scripts;
  if (s !== undefined && (typeof s !== 'object' || s === null || Array.isArray(s))) unknown(`${rel(inv.root, path.join(dir, MANIFEST))} has a "scripts" field that is not an object`);
  const scripts: Record<string, string> = {};
  for (const [k, v] of Object.entries((s ?? {}) as Record<string, unknown>)) {
    if (typeof v !== 'string') unknown(`${rel(inv.root, path.join(dir, MANIFEST))} script "${k}" is not a string`);
    scripts[k] = v as string;
  }
  const localDeps: string[] = [];
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'overrides', 'resolutions']) {
    const deps = j[field];
    if (!deps || typeof deps !== 'object') continue;
    const walkDeps = (o: unknown) => {
      if (typeof o === 'string') {
        const m = o.match(/^(?:file|link|portal):(.+)$/) ?? o.match(/^(\.{1,2}\/.*|\/.*)$/);
        if (m) localDeps.push(path.resolve(dir, m[1]!.replace(/^~(?=\/)/, os.homedir())));
      } else if (o && typeof o === 'object') for (const v of Object.values(o as Record<string, unknown>)) walkDeps(v);
    };
    walkDeps(deps);
  }
  const w = j.workspaces;
  const workspaces = Array.isArray(w) ? w : w && typeof w === 'object' && Array.isArray((w as { packages?: unknown }).packages) ? ((w as { packages: unknown[] }).packages) : [];
  const m: Manifest = { dir, scripts, localDeps, workspaces: workspaces.filter((x): x is string => typeof x === 'string') };
  inv.manifests.set(dir, m);
  return m;
}

/** Workspace member patterns declared at `dir` besides package.json (pnpm-workspace.yaml / lerna.json `packages`). */
function otherWorkspacePatterns(dir: string): string[] {
  const out: string[] = [];
  const yaml = readSmall(path.join(dir, 'pnpm-workspace.yaml'));
  if (yaml !== null) {
    let inPackages = false;
    for (const line of yaml.split(/\r?\n/)) {
      if (/^packages\s*:/.test(line)) inPackages = true;
      else if (/^\S/.test(line)) inPackages = false;
      else if (inPackages) {
        const m = line.match(/^\s*-\s*["']?([^"'#]+?)["']?\s*(?:#.*)?$/);
        if (m) out.push(m[1]!);
      }
    }
  }
  const lerna = readSmall(path.join(dir, 'lerna.json'));
  if (lerna !== null) {
    try {
      const p = (JSON.parse(lerna) as { packages?: unknown }).packages;
      if (Array.isArray(p)) out.push(...p.filter((x): x is string => typeof x === 'string'));
    } catch {
      unknown(`${path.join(dir, 'lerna.json')} cannot be parsed`);
    }
  }
  return out;
}

/** Directories matching workspace patterns (negations ignored: union), also outside the walk (node_modules, `../x`). */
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
    const isMatch = picomatch(pat, { dot: true });
    let n = 0;
    const visited = new Set<string>();
    const walk = (d: string, depth: number) => {
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      if (ents.some((e) => e.name === MANIFEST) && isMatch(path.relative(root, d).split(path.sep).join('/'))) out.add(d);
      if (depth >= (pat.includes('**') ? WALK_DEPTH : segs.length - first)) return;
      for (const e of ents) {
        if (++n > WALK_ENTRIES) unknown(`the workspace pattern ${raw} matches too many directories to check`);
        if (e.name === '.git') continue;
        const p = path.join(d, e.name);
        // symlinked members count (a package manager follows them); each real directory once
        let real = p;
        if (e.isSymbolicLink()) {
          try {
            if (!fs.statSync(p).isDirectory()) continue;
            real = fs.realpathSync(p);
          } catch {
            continue;
          }
        } else if (!e.isDirectory()) continue;
        if (visited.has(real)) continue;
        visited.add(real);
        walk(p, depth + 1);
      }
    };
    walk(start, 0);
  }
  return [...out];
}

/**
 * Every manifest a package manager can run scripts from: the walk's, those in `dirs` and their parents, the declared
 * workspace members of any of them and their local (`file:`) dependencies, transitively (bounded).
 */
function allManifests(inv: Inventory, dirs: string[]): Manifest[] {
  if (inv.incomplete) unknown(inv.incomplete);
  const todo: string[] = [];
  for (const [d, names] of inv.files) if (names.has(MANIFEST)) todo.push(d);
  for (const d of dirs) for (let x = d, k = 0; k < 64; x = path.dirname(x), k++) {
    todo.push(x);
    if (path.dirname(x) === x) break;
  }
  const out = new Map<string, Manifest>();
  const done = new Set<string>();
  while (todo.length) {
    const d = todo.pop()!;
    if (done.has(d)) continue;
    done.add(d);
    if (done.size > 4096) unknown('too many packages to check');
    const m = manifestAt(inv, d);
    for (const p of [...(m ? memberDirs(d, m.workspaces) : []), ...memberDirs(d, otherWorkspacePatterns(d))]) todo.push(p);
    if (!m) continue;
    out.set(d, m);
    todo.push(...m.localDeps);
  }
  return [...out.values()];
}

// ------------------------------------------------------------ settings that swap the program code runs under

const STD_SHELL_PATH = /^(?:(?:\/usr(?:\/local)?|\/opt\/homebrew|\/opt\/local)?\/bin\/)?(?:sh|bash|dash|zsh|ksh|mksh|ash)$/;
/** node-options values that load no code (heap sizes, warnings, inspection off …). */
const NODE_OPTION_LOADS = /(?:^|\s)(?:-r|--require|--import|--loader|--experimental-loader|--experimental-(?:vm-)?modules?-?\w*|--env-file|--env-file-if-exists|--watch|--test|--eval|-e|--print|-p|--inspect\w*|--openssl-config|--redirect-warnings|--snapshot-blob|--experimental-\w*)(?:[=\s]|$)/;

/** Quoted strings of a TOML/YAML value (`"a"`, `['a', 'b']`), or the bare value's comma-separated words. */
function valueStrings(v: string): string[] {
  const q = [...v.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '');
  if (q.length) return q.filter(Boolean);
  const bare = v.replace(/\s+#.*$/, '').replace(/^\[|\]$/g, '').trim();
  return bare ? bare.split(/\s*,\s*/).filter(Boolean) : [];
}

/**
 * The settings in `dir` that make `tool` run project code under another program, with the files they name (final
 * review, T410: those files are fingerprinted, or nothing is remembered). `bases`: other directories a relative value
 * may be relative to (the file's own directory comes first). A `userconfig`/`globalconfig` named there is read and
 * checked as settings too (bounded).
 */
function settingsSwaps(dir: string, tool: 'npm' | 'pnpm' | 'yarn' | 'bun', bases: string[]): Swap[] {
  const at = (f: string) => path.join(dir, f);
  const out: Swap[] = [];
  const base = [dir, ...bases];
  const add = (why: string, r: { files: string[]; unresolved?: string }) => out.push({ why, files: [...new Set(r.files)], ...(r.unresolved ? { unresolved: r.unresolved } : {}) });
  const npmrc = readSmall(at('.npmrc')) ?? (path.basename(dir) === 'pnpm' ? readSmall(at('rc')) : null);
  if (npmrc !== null) out.push(...npmrcSwaps(npmrc, rel(dir, at('.npmrc')), base, 0));
  if (tool === 'pnpm') {
    const y = readSmall(at('pnpm-workspace.yaml'));
    if (y !== null) {
      for (const line of y.split(/\r?\n/)) {
        const m = line.match(/^\s*["']?(scriptShell|shellEmulator|nodeOptions|pnpmfile|globalPnpmfile|script-shell|node-options)["']?\s*:\s*(.*?)\s*$/);
        if (!m) continue;
        const v = m[2]!.replace(/^["']|["']$/g, '').replace(/\s+#.*$/, '');
        if (/^(?:scriptShell|script-shell)$/.test(m[1]!) && v && !STD_SHELL_PATH.test(v)) add(`pnpm-workspace.yaml ${m[1]}: ${v}`, refFiles(v, base, 'program'));
        if (/^(?:nodeOptions|node-options)$/.test(m[1]!) && NODE_OPTION_LOADS.test(v)) add(`pnpm-workspace.yaml ${m[1]}: ${v}`, nodeOptionRefs(v, base));
        if (/pnpmfile/i.test(m[1]!)) add(`pnpm-workspace.yaml ${m[1]}: ${v}`, refFiles(v, base, 'file'));
      }
    }
    for (const f of ['.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs']) if (fs.existsSync(at(f))) add(`${f} (pnpm loads its hooks as code)`, { files: [at(f)] });
  }
  if (tool === 'yarn') {
    const yml = readSmall(at('.yarnrc.yml'));
    if (yml !== null) {
      const lines = yml.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i]!.match(/^\s*["']?(yarnPath|plugins|injectEnvironmentFiles)["']?\s*:\s*(.*?)\s*$/);
        if (!m || (m[1] !== 'yarnPath' && /^\[\s*\]$/.test(m[2]!))) continue;
        const why = `.yarnrc.yml ${m[1]}: ${m[2] || '…'} (yarn loads it as code on every command)`;
        // a list on the lines that follow (`- path: .yarn/plugins/x.cjs`, `- .env.yarn`): every entry names a file
        const vals = m[2] ? valueStrings(m[2]) : [];
        if (!m[2]) for (let k = i + 1; k < lines.length && !/^\S/.test(lines[k]!); k++) {
          const e = lines[k]!.match(/^\s*-?\s*(?:path\s*:\s*)?(.*?)\s*$/);
          if (e && e[1] && !/^(?:spec|checksum)\s*:/.test(e[1]) && !e[1].startsWith('#')) vals.push(...valueStrings(e[1]));
        }
        const files: string[] = [];
        let unresolved: string | undefined;
        for (const v of vals) {
          const r = refFiles(v.replace(/\?$/, ''), base, 'file');
          files.push(...r.files);
          unresolved ??= r.unresolved;
        }
        if (!vals.length) unresolved ??= 'its entries cannot be read';
        add(why, { files, unresolved });
      }
    }
    const y1 = readSmall(at('.yarnrc'));
    if (y1 !== null) for (const line of y1.split(/\r?\n/)) {
      const m = line.match(/^\s*["']?(yarn-path|script-shell|--?[\w.-]*script-shell)["']?\s+(.*?)\s*$/);
      if (m && !(/script-shell/.test(m[1]!) && STD_SHELL_PATH.test(m[2]!.replace(/^["']|["']$/g, '')))) add(`.yarnrc ${m[1]} ${m[2]}`, refFiles(m[2]!, base, /script-shell/.test(m[1]!) ? 'program' : 'file'));
    }
  }
  if (tool === 'bun') {
    const b = readSmall(at('bunfig.toml'));
    if (b !== null) {
      let section = '';
      for (const line of b.split(/\r?\n/)) {
        const s = line.match(/^\s*\[([^\]]+)\]/);
        if (s) section = s[1]!.trim();
        const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*?)\s*$/);
        if (!m) continue;
        const why = `bunfig.toml ${section ? section + '.' : ''}${m[1]} = ${m[2]}`;
        if (/preload/i.test(m[1]!)) {
          const files: string[] = [];
          let unresolved: string | undefined = /^\[[^\]]*$/.test(m[2]!) ? 'a preload list over several lines' : undefined;
          for (const v of valueStrings(m[2]!)) {
            const r = refFiles(v, base, 'module');
            files.push(...r.files);
            unresolved ??= r.unresolved;
          }
          add(why, { files, unresolved });
        } else if (section === 'run' && m[1] === 'shell' && !/^["']?(?:bun|system)["']?$/.test(m[2]!)) add(why, refFiles(m[2]!, base, 'program'));
        else if (section === 'run' && m[1] === 'bun') add(why, { files: [] });
      }
    }
  }
  return out;
}

/** The .npmrc keys that swap the program (T410), with the files they name; a userconfig/globalconfig named there is read too. */
function npmrcSwaps(text: string, file: string, bases: string[], depth: number): Swap[] {
  const out: Swap[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([\w.@/:-]+)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const k = m[1]!.toLowerCase().replace(/_/g, '-');
    const v = m[2]!.replace(/^["']|["']$/g, '');
    const why = `${file} ${k} = ${v}`;
    const push = (r: { files: string[]; unresolved?: string }) => out.push({ why, files: r.files, ...(r.unresolved ? { unresolved: r.unresolved } : {}) });
    if ((k === 'script-shell' || k === 'shell') && v && !STD_SHELL_PATH.test(v)) push(refFiles(v, bases, 'program'));
    else if (k === 'node-options' && NODE_OPTION_LOADS.test(v)) push(nodeOptionRefs(v, bases));
    else if (k === 'git' && v && !/^(?:(?:\/usr(?:\/local)?)?\/bin\/)?git$/.test(v)) push(refFiles(v, bases, 'program'));
    else if (k === 'node-gyp' || k === 'onload-script' || k === 'pnpmfile' || k === 'global-pnpmfile' || k === 'init-module') push(refFiles(v, bases, 'file'));
    // `prefix` in a settings file is where GLOBAL installs go (npm docs): still a swap for the floor, but it names no project file
    else if (k === 'prefix') push({ files: [] });
    else if (k === 'userconfig' || k === 'globalconfig') {
      const r = refFiles(v, bases, 'file');
      push(r);
      if (depth < 4) for (const f of r.files) {
        const t = readSmall(f);
        if (t !== null) out.push(...npmrcSwaps(t, f, [path.dirname(f), ...bases], depth + 1));
      }
    }
  }
  return out;
}

/** Environment words (prefix assignments and exports on the line) that change what a package manager runs. */
const NPM_ENV_OK = /^(?:loglevel|color|progress|fund|audit|update[-_]notifier|yes|workspaces?|include[-_]workspace[-_]root|if[-_]present|ignore[-_]scripts|foreground[-_]scripts|cache|registry|production|omit|include|legacy[-_]peer[-_]deps|engine[-_]strict|unicode|timing|logs[-_]dir|logs[-_]max|save|save[-_]exact|save[-_]dev|offline|prefer[-_]offline|prefer[-_]online|strict[-_]ssl|ca|cafile|user[-_]agent|frozen[-_]lockfile|store[-_]dir|virtual[-_]store[-_]dir)$/i;
/** npm settings (in the environment) that swap the program and name it: a swap with the files they name (final review). */
const NPM_ENV_SWAP = /^(?:userconfig|globalconfig|script[-_]shell|shell|node[-_]options|git|node[-_]gyp|onload[-_]script|pnpmfile|global[-_]pnpmfile|init[-_]module)$/i;
function envHit(env: string[], bases: string[]): string | null {
  for (const e of env) {
    const m = e.match(/^([A-Za-z_][\w]*)=([\s\S]*)$/);
    if (!m) continue;
    const n = m[1]!;
    const v = m[2]!.replace(/^(["'])([\s\S]*)\1$/, '$2');
    const npm = n.match(/^npm_config_(.+)$/i);
    if (npm && NPM_ENV_SWAP.test(npm[1]!)) {
      for (const s of npmrcSwaps(`${npm[1]!.toLowerCase()}=${v}`, `${n} in the environment:`, bases, 0)) swap(s.why, s.files, s.unresolved);
      continue;
    }
    if (npm && !NPM_ENV_OK.test(npm[1]!)) return `${n} in the environment changes what the package manager runs`;
    if (/^(?:YARN_YARN_PATH|YARN_RC_FILENAME|YARN_PLUGINS|YARN_INJECT_ENVIRONMENT_FILES|BUN_CONFIG_PRELOAD)$/i.test(n)) {
      const files: string[] = [];
      let unresolved: string | undefined;
      for (const w of v.split(/[;,]/).filter(Boolean)) {
        // YARN_RC_FILENAME names the settings file yarn looks for in each directory
        const r = /RC_FILENAME/i.test(n) ? { files: bases.map((b) => path.resolve(b, w)), unresolved: computed(w) ? `${w} is only known when it runs` : undefined } : refFiles(w, bases, /PRELOAD/i.test(n) ? 'module' : 'file');
        files.push(...r.files);
        unresolved ??= r.unresolved;
      }
      swap(`${n}=${v} in the environment changes what the package manager runs`, files, unresolved);
      continue;
    }
    if (/^PNPM_HOME$/i.test(n)) return `${n} in the environment changes what the package manager runs`;
  }
  return null;
}

// ------------------------------------------------------------ package managers

type Tool = 'npm' | 'pnpm' | 'yarn' | 'bun';

const LIFECYCLE_INSTALL = ['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare', 'dependencies'];
const LIFECYCLE: Record<string, string[]> = {
  install: [...LIFECYCLE_INSTALL, 'preuninstall', 'uninstall', 'postuninstall', 'prepack', 'postpack'],
  test: ['pretest', 'test', 'posttest'],
  start: ['prestart', 'start', 'poststart'],
  stop: ['prestop', 'stop', 'poststop'],
  restart: ['prerestart', 'restart', 'postrestart', 'prestop', 'stop', 'poststop', 'prestart', 'start', 'poststart'],
  pack: ['prepack', 'prepare', 'postpack'],
  publish: ['prepublishOnly', 'prepack', 'prepare', 'postpack', 'prepublish', 'publish', 'postpublish'],
  version: ['preversion', 'version', 'postversion'],
};
/** Every lifecycle script name of every package manager: what an unknown subcommand may run. */
const ALL_LIFECYCLE = [...new Set([...Object.values(LIFECYCLE).flat(), 'preshrinkwrap', 'shrinkwrap', 'postshrinkwrap', 'prediff', 'postdiff', 'prerebuild', 'rebuild', 'postrebuild', 'predeploy', 'deploy', 'postdeploy', 'preprune', 'postprune'])];

/** Subcommands whose effect is exactly known (and verified against the tools' docs), per tool → lifecycle set or 'run'. */
const INSTALL_WORDS = ['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isnt', 'isnta', 'isntal', 'isntall', 'add', 'ci', 'clean-install', 'ic', 'install-clean', 'isntall-clean', 'update', 'up', 'upgrade', 'udpate', 'dedupe', 'ddp', 'prune', 'link', 'ln', 'uninstall', 'remove', 'rm', 'r', 'un', 'unlink', 'rebuild', 'rb', 'import', 'unplug', 'fetch'];
const INSTALL_TEST_WORDS = ['cit', 'it', 'install-test', 'install-ci-test', 'clean-install-test', 'sit'];
const RUN_WORDS = ['run', 'run-script', 'rum', 'urn', 'rn'];
const EXEC_WORDS = ['exec', 'x', 'dlx', 'explore'];
/** Commands that run no project script (from each tool's command reference); skipped only when no script has the name. */
const NO_PROJECT_CODE: Record<Tool, Set<string>> = {
  npm: new Set(['audit', 'view', 'info', 'show', 'v', 'ls', 'list', 'll', 'la', 'outdated', 'search', 'find', 's', 'se', 'whoami', 'ping', 'prefix', 'root', 'help', 'help-search', 'docs', 'home', 'bugs', 'repo', 'fund', 'explain', 'why', 'query', 'owner', 'author', 'dist-tag', 'access', 'team', 'org', 'profile', 'token', 'login', 'logout', 'adduser', 'add-user', 'star', 'stars', 'unstar', 'deprecate', 'unpublish', 'completion', 'sbom', 'doctor']),
  yarn: new Set(['audit', 'info', 'list', 'why', 'outdated', 'licenses', 'owner', 'help', 'versions', 'login', 'logout', 'search', 'tag', 'team', 'access', 'npm', 'config', 'cache', 'bin', 'dir']),
  pnpm: new Set(['audit', 'ls', 'list', 'll', 'la', 'why', 'outdated', 'view', 'info', 'show', 'v', 'help', 'root', 'bin', 'licenses', 'search', 'docs', 'home', 'bugs', 'repo', 'whoami', 'ping', 'login', 'logout', 'adduser', 'owner', 'dist-tag', 'sbom', 'store', 'config', 'c', 'get', 'doctor', 'cache']),
  bun: new Set(['outdated', 'info', 'why', 'help', 'pm', 'upgrade', 'completions', 'audit', 'repl']),
};
/** Built-in commands of yarn (1 and berry with the standard plugins), pnpm and bun: `<tool> X` runs the script X only when X is none of these. */
const BUILTINS: Record<Exclude<Tool, 'npm'>, Set<string>> = {
  yarn: new Set(['access', 'add', 'audit', 'autoclean', 'bin', 'cache', 'check', 'config', 'constraints', 'create', 'dedupe', 'dlx', 'exec', 'explain', 'generate-lock-entry', 'global', 'help', 'import', 'info', 'init', 'install', 'licenses', 'link', 'list', 'login', 'logout', 'node', 'npm', 'outdated', 'owner', 'pack', 'patch', 'patch-commit', 'plugin', 'policies', 'publish', 'rebuild', 'remove', 'run', 'search', 'sdks', 'set', 'stage', 'tag', 'team', 'test', 'unlink', 'unplug', 'up', 'upgrade', 'upgrade-interactive', 'version', 'versions', 'why', 'workspace', 'workspaces', 'dir', 'focus', 'start', 'env']),
  pnpm: new Set(['add', 'approve-builds', 'audit', 'bin', 'cache', 'cat-file', 'cat-index', 'c', 'config', 'create', 'dedupe', 'deploy', 'dlx', 'doctor', 'env', 'exec', 'fetch', 'find-hash', 'get', 'help', 'i', 'ignored-builds', 'import', 'init', 'install', 'install-test', 'it', 'licenses', 'link', 'list', 'ln', 'ls', 'll', 'la', 'outdated', 'pack', 'patch', 'patch-commit', 'patch-remove', 'prune', 'publish', 'rb', 'rebuild', 'recursive', 'multi', 'm', 'remove', 'rm', 'un', 'uninstall', 'unlink', 'up', 'update', 'upgrade', 'root', 'run', 'run-script', 'self-update', 'server', 'set', 'setup', 'start', 'store', 'test', 't', 'tst', 'why', 'view', 'info', 'show', 'v', 'login', 'logout', 'adduser', 'whoami', 'docs', 'home', 'bugs', 'repo', 'search', 'owner', 'dist-tag', 'ping', 'prefix', 'query', 'version', 'sbom', 'completion', 'x', 'restart', 'stop', 'add-user']),
  bun: new Set(['add', 'a', 'build', 'create', 'c', 'init', 'install', 'i', 'link', 'unlink', 'outdated', 'patch', 'patch-commit', 'pm', 'publish', 'remove', 'rm', 'run', 'test', 'update', 'upgrade', 'x', 'exec', 'repl', 'audit', 'info', 'why', 'help', 'completions', 'discord', 'feedback']),
};
/** Options that take the next word as their value (else an option is a flag; `--opt=v` always carries its own). */
const PM_VALUE_OPTS = new Set(['--registry', '--cache', '--userconfig', '--globalconfig', '--loglevel', '--tag', '--otp', '--scope', '--reporter', '--network-concurrency', '--mutex', '--modules-folder', '--cache-folder', '--test-name-pattern', '--timeout', '--script-shell', '--node-options', '--access', '--preid', '--omit', '--include', '--install-strategy', '--lockfile-dir', '--virtual-store-dir', '--store-dir', '--config', '--prefix', '-C', '--dir', '--cwd', '-w', '--workspace', '--filter', '-F', '--filter-prod', '--package', '-p', '--call', '-c', '--shell', '--changed-files-ignore-pattern', '--test-pattern', '--concurrency', '--workspace-concurrency', '--use-node-version', '--resolution-mode']);

/** Options known to take no value (so the word after them is not theirs); any other option before the subcommand is ambiguous. */
const PM_FLAG_OPTS = new Set(['--workspaces', '-ws', '--include-workspace-root', '--if-present', '--ignore-scripts', '--silent', '-s', '--verbose', '-d', '-dd', '-ddd', '--quiet', '-q', '--yes', '-y', '--no', '--global', '-g', '--save', '-S', '--save-dev', '-D', '--save-exact', '-E', '--save-optional', '-O', '--save-peer', '--force', '-f', '--legacy-peer-deps', '--strict-peer-deps', '--dry-run', '--json', '--parseable', '--long', '-l', '--all', '-a', '--recursive', '-r', '-R', '--production', '--prod', '-P', '--dev', '--prefer-offline', '--prefer-online', '--offline', '--foreground-scripts', '--frozen-lockfile', '--immutable', '--immutable-cache', '--pure-lockfile', '--stream', '--parallel', '--sequential', '--aggregate-output', '--no-bail', '--bail', '--no-color', '--workspace-root', '-W', '--ignore-workspace-root-check', '--ignore-workspace', '--shamefully-hoist', '--fix', '--watch', '--coverage', '--help', '-h', '--version', '-v', '-V', '--topological', '--interlaced', '--exact', '--tilde', '--caret', '--non-interactive', '--check-files', '--flat', '--no-lockfile', '--skip-integrity-check', '--update-checksums', '--refresh-lockfile', '--inline-builds']);

/** Script names (with every pre/post hook) a package-manager command line can run, 'all', and command lines it runs. */
interface PmRun {
  names: Set<string> | 'all';
  /** Command lines run as such (exec forms, `-c` strings, whitespace-holding words), judged in every manifest dir. */
  lines: string[];
  /** Directories and files named by option values (`--prefix`, `-C`, `--dir`, `--cwd` …), resolved later. */
  paths: string[];
  /** Program-swapping settings given as options (`--userconfig F`), resolved where the command runs. */
  settings: { key: string; value: string | undefined; why: string }[];
}

function withHooks(names: Iterable<string>, into: Set<string>): void {
  for (const n of names) into.add(n).add(`pre${n}`).add(`post${n}`);
}

/** What `argv` (prog first: npm/pnpm/yarn/bun) can run; `scripts` are the names defined anywhere in the inventory. */
function analysePm(tool: Tool, argv: string[], scripts: ReadonlySet<string>): PmRun {
  const run: PmRun = { names: new Set(), lines: [], paths: [], settings: [] };
  const names = run.names as Set<string>;
  let all = false;
  const words: string[] = [];
  /** Where each word is in argv. */
  const wordAt: number[] = [];
  /** Indices into `words` that may be the subcommand. */
  const subAt: number[] = [];
  let ambiguous = false;
  let info = false;
  /** argv positions of words and option values only known at run time; argv positions of exec subcommands / binaries. */
  const computedAt: number[] = [];
  const execAt: number[] = [];
  let i = 1;
  for (; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    if (a.startsWith('-') && a.length > 1) {
      const eq = a.indexOf('=');
      const name = eq > 0 ? a.slice(0, eq) : a;
      let value: string | undefined = eq > 0 ? a.slice(eq + 1) : undefined;
      if (value === undefined && /^-[CwFcp]./.test(a)) value = a.slice(2);
      if (value === undefined && PM_VALUE_OPTS.has(name) && !(tool === 'pnpm' && name === '-w') && !(tool === 'bun' && name === '-p')) value = argv[++i];
      // an option not known to take no value, before the subcommand, may take the next word: both readings count
      else if (value === undefined && !words.length && !PM_FLAG_OPTS.has(name) && !/^--no-/.test(name)) ambiguous = true;
      // settings given as options (`--userconfig F`, `--script-shell X`, pnpm's `--config.pnpmfile=F`): swaps, with what they name
      const key = name.replace(/^--(?:config\.)?/, '');
      if (/^--/.test(name) && key !== 'prefix' && NPM_ENV_SWAP.test(key)) run.settings.push({ key: key.toLowerCase().replace(/_/g, '-'), value, why: `${argv[0]} ${name} changes the program scripts run under` });
      if (value !== undefined) {
        if (computed(value)) computedAt.push(i);
        if (/\s/.test(value)) run.lines.push(value);
        run.paths.push(value);
      }
      if (/^(?:--version|-v|-V|--help|-h)$/.test(a) && !words.length) info = true;
      continue;
    }
    if (computed(a)) computedAt.push(i);
    if (/\s/.test(a)) run.lines.push(a);
    words.push(a);
    wordAt.push(i);
  }
  const after = argv.slice(i + 1);
  for (const w of after) if (/\s/.test(w)) run.lines.push(w);
  subAt.push(0);
  if (ambiguous) subAt.push(1);
  const unknownSub = (rest: string[]) => {
    for (const n of ALL_LIFECYCLE) names.add(n);
    withHooks(rest, names);
  };
  const execLine = (s: number) => {
    // the argv after word `s` (an exec subcommand: its own leading options skipped; else the binary itself), as one line
    let k = s < words.length ? wordAt[s]! + (EXEC_WORDS.includes(words[s]!) || ['create', 'node', 'init', 'innit'].includes(words[s]!) ? 1 : 0) : argv.length;
    while (k < argv.length && argv[k]!.startsWith('-') && argv[k] !== '--') k += PM_VALUE_OPTS.has(argv[k]!) ? 2 : 1;
    const rest = argv.slice(k).filter((w) => w !== '--');
    if (rest.length) run.lines.push(rest.map(shellQuote).join(' '));
    // (`npm explore PKG -- CMD`: the words after `--` are the command on their own)
    if (after.length) run.lines.push(after.map(shellQuote).join(' '));
  };
  for (const s of subAt) {
    const sub = words[s];
    const rest = words.slice(s + 1);
    if (sub === undefined) {
      // bare `yarn` / `bun` installs; bare npm/pnpm print help; `--version` / `--help` run nothing of the project
      if (s === 0 && !info && (tool === 'yarn' || tool === 'bun')) for (const n of LIFECYCLE.install!) names.add(n);
      continue;
    }
    if (NO_PROJECT_CODE[tool].has(sub) && !scripts.has(sub) && !(sub === 'audit' && rest.includes('fix'))) {
      if (tool === 'yarn' && sub === 'npm' && rest[0] === 'publish') for (const n of LIFECYCLE.publish!) names.add(n);
      continue;
    }
    if (RUN_WORDS.includes(sub)) {
      withHooks(rest, names);
      continue;
    }
    if (EXEC_WORDS.includes(sub) || (tool !== 'npm' && ['create', 'node'].includes(sub)) || (tool === 'npm' && (sub === 'init' || sub === 'create' || sub === 'innit'))) {
      execLine(s);
      execAt.push(wordAt[s]!);
      if (sub === 'init' || sub === 'create' || sub === 'innit') for (const n of ALL_LIFECYCLE) names.add(n);
      continue;
    }
    if (tool === 'yarn' && (sub === 'workspace' || sub === 'workspaces')) {
      // `yarn workspace W …rest`, `yarn workspaces foreach [opts] …rest`, `yarn workspaces run X`: rest as its own command
      const tail = sub === 'workspace' ? rest.slice(1) : rest.filter((w) => w !== 'foreach');
      const inner = analysePm(tool, [tool, ...tail, ...(after.length ? ['--', ...after] : [])], scripts);
      if (inner.names === 'all') all = true;
      else for (const n of inner.names) names.add(n);
      run.lines.push(...inner.lines);
      run.paths.push(...inner.paths);
      continue;
    }
    if (tool === 'pnpm' && (sub === 'recursive' || sub === 'multi' || sub === 'm')) {
      const inner = analysePm(tool, [tool, ...rest, ...(after.length ? ['--', ...after] : [])], scripts);
      if (inner.names === 'all') all = true;
      else for (const n of inner.names) names.add(n);
      run.lines.push(...inner.lines);
      continue;
    }
    if (INSTALL_TEST_WORDS.includes(sub) && tool !== 'bun') {
      for (const n of [...LIFECYCLE.install!, ...LIFECYCLE.test!]) names.add(n);
      continue;
    }
    if (INSTALL_WORDS.includes(sub) && (tool === 'npm' || BUILTINS[tool].has(sub)) && !(tool !== 'npm' && scripts.has(sub) && !['install', 'i', 'add'].includes(sub))) {
      for (const n of LIFECYCLE.install!) names.add(n);
      run.paths.push(...rest);
      continue;
    }
    const lc = { test: 'test', t: 'test', tst: 'test', start: 'start', stop: 'stop', restart: 'restart', pack: 'pack', publish: 'publish', version: 'version' }[sub];
    if (lc && (tool !== 'bun' || ['publish', 'pack'].includes(lc))) {
      for (const n of LIFECYCLE[lc]!) names.add(n);
      withHooks(rest, names);
      continue;
    }
    // `yarn X` / `pnpm X` / `bun X`: the script X when X is a script and not a built-in of that tool; when X is neither,
    // the tool runs the binary X of the dependencies (`yarn eslint .`), which is judged as that command line
    if (tool !== 'npm' && !BUILTINS[tool].has(sub)) {
      withHooks([sub], names);
      if (!scripts.has(sub)) {
        execLine(s);
        execAt.push(wordAt[s]!);
      }
      continue;
    }
    // anything else (an unknown subcommand, an alias we do not know, a built-in that shares a script's name): every
    // lifecycle script and every word as a script name
    withHooks([sub], names);
    unknownSub(rest);
  }
  // a word only known at run time can be a script name (`npm run "$S"`): every script; inside a command line an exec
  // form or a binary runs (`npx tsc -p "$DIR"`), it is judged with that line instead
  const execFrom = execAt.length === subAt.length && execAt.length ? Math.min(...execAt) : Infinity;
  if (all || computedAt.some((k) => k <= execFrom)) run.names = 'all';
  return run;
}

// ------------------------------------------------------------ make

interface MakeRule {
  targets: string[];
  deps: string[];
  lines: string[];
}
interface PatternRule {
  target: string;
  deps: string[];
  lines: string[];
  where: string;
}
interface MakeDb {
  /** Directories `-I` / `--include-dir` name: make looks for a relative include there too. */
  incDirs?: string[];
  first?: string;
  defaultGoal?: string;
  rules: Map<string, MakeRule[]>;
  /** Pattern, suffix, static-pattern and .DEFAULT rules of the makefiles. */
  patterns: PatternRule[];
  vars: Map<string, string[]>;
  files: string[];
  /** Names make tries to remake before anything else: the makefiles and the files they include. */
  remake: Set<string>;
  /** Shell code make runs while reading the makefiles (`VAR != cmd`, `$(shell cmd)` outside recipes). */
  parseTime: { where: string; text: string }[];
  /** Why the target narrowing cannot be trusted (`$(eval …)`, `.SECONDEXPANSION`): every recipe is judged. */
  dynamic?: string;
  /** Why a SHELL / .SHELLFLAGS setting swaps the program recipes run under. */
  shellSwap?: string;
}

const MAX_ALTERNATIVES = 64;
const SHELL_OPTS = String.raw`(?:\s+(?:[-+][a-zA-Z]*o\s+[\w-]+|-[a-zA-Z]+))*`;
const STANDARD_SHELL = new RegExp(String.raw`^(?:(?:(?:/usr(?:/local)?|/opt/homebrew)?/bin/)|/usr/bin/env\s+)?(?:sh|bash|dash|zsh|ksh)${SHELL_OPTS}$`);
/** .SHELLFLAGS made of shell options only (`-ec`, `-eu -o pipefail -c`). */
const STANDARD_FLAGS = new RegExp(String.raw`^\s*(?:[-+][a-zA-Z]*o\s+[\w-]+|-[a-zA-Z]+)${SHELL_OPTS}\s*$`);

function newDb(): MakeDb {
  const vars = new Map<string, string[]>();
  for (const [k, v] of Object.entries(MAKE_DEFAULT_VARS)) vars.set(k, [v]);
  vars.set('MAKE', ['make']);
  vars.set('SHELL', ['/bin/sh']);
  return { rules: new Map(), patterns: [], vars, files: [], remake: new Set(), parseTime: [] };
}

/** Make's own variables that only the defaults define (a makefile's definition replaces, not joins, these). */
const DEFAULTS_REPLACED = new Set([...Object.keys(MAKE_DEFAULT_VARS), 'MAKE', 'SHELL']);

function setVar(db: MakeDb, name: string, op: string, value: string, where: string): void {
  if (name === 'SHELL' && !STANDARD_SHELL.test(value.trim())) db.shellSwap ??= `${where} sets SHELL = ${value}`;
  if (name === '.SHELLFLAGS' && value.trim() && !STANDARD_FLAGS.test(value)) db.shellSwap ??= `${where} sets .SHELLFLAGS = ${value}`;
  if (/^(?:MAKEFLAGS|GNUMAKEFLAGS|MFLAGS)$/.test(name) && /eval|(?:^|\s)-[a-zA-Z]*[CfEI]|--(?:file|makefile|directory|include)/.test(value)) db.dynamic ??= `${where} sets ${name} = ${value}`;
  let alts = db.vars.get(name) ?? [];
  if (DEFAULTS_REPLACED.has(name) && alts.length === 1 && alts[0] === (name === 'MAKE' ? 'make' : name === 'SHELL' ? '/bin/sh' : MAKE_DEFAULT_VARS[name]) && op !== '+=' && op !== '?=') alts = [];
  if (op === '+=') {
    if (!alts.length) alts.push(value);
    else alts = alts.map((a) => `${a} ${value}`);
  } else alts.push(value); // every definition is a possible value (conditionals, later overrides, ?= …): union
  const uniq = [...new Set(alts)];
  if (uniq.length > MAX_ALTERNATIVES) unknown(`the make variable ${name} has too many definitions to check`);
  db.vars.set(name, uniq);
}

/** Text with `$(shell …)` / `${shell …}` that make runs while reading (outside recipes). */
const SHELL_CALL = /\$[({]shell[\s)}]/;

/** Parse makefile text into the db. */
function parseMake(file: string, db: MakeDb, depth: number, optional: boolean, base: string): void {
  const text = readSmall(file);
  if (text === null) {
    // `-include` / `sinclude` of a missing file is ignored by make too; a missing `include` is remade by a rule or fails
    if (depth > 0 && !optional) {
      const name = path.relative(path.dirname(db.files[0] ?? file), file);
      db.remake.add(name);
      if (!fs.existsSync(file) && db.rules.has(name)) return;
      unknown(`the included makefile ${file} cannot be read`);
    }
    return;
  }
  if (db.files.includes(file)) return;
  db.files.push(file);
  db.remake.add(path.relative(base, file) || path.basename(file));
  const dir = path.dirname(file);
  const label = rel(base, file);
  let prefix = '\t';
  let cur: { lines: string[] }[] = [];
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    if (line.startsWith(prefix) && cur.length) {
      const body = line.slice(prefix.length).replace(/^[\s@+-]+/, '').trim();
      for (const r of cur) r.lines.push(body);
      continue;
    }
    if (/^\s*(?:#|$)/.test(line)) continue;
    const t = line.trim();
    // T335 r3: shell code anywhere outside a recipe runs while make reads (conditionals, rule lines, assignments); an
    // `$(eval …)` makes rules from text: its expansion (with the variables it names) is judged, and no target narrowing
    if (SHELL_CALL.test(t)) db.parseTime.push({ where: `${label} (run while make reads it)`, text: t });
    if (/\$[({]eval[\s)]/.test(t)) {
      db.dynamic ??= `${label} uses $(eval …), which makes rules while make reads`;
      db.parseTime.push({ where: `${label} ($(eval …) while make reads it)`, text: t });
    }
    // define NAME [op] … endef (any operator, T335 r3: `define DV ::=`)
    const def = t.match(/^(?:(?:override|export|private)\s+)*define\s+([^\s:+?!=]+)\s*(:::=|::=|:=|\+=|\?=|!=|=)?\s*$/);
    if (def) {
      const body: string[] = [];
      while (++li < lines.length && !/^\s*endef\b/.test(lines[li]!)) body.push(lines[li]!);
      const value = body.join('\n');
      if (def[2] === '!=') db.parseTime.push({ where: `${label} (run while make reads it)`, text: value });
      if (SHELL_CALL.test(value) || /\$[({]eval[\s)]/.test(value)) db.parseTime.push({ where: `${label} define ${def[1]}`, text: value });
      setVar(db, def[1]!, def[2] === '+=' ? '+=' : '=', value, label);
      cur = [];
      continue;
    }
    const inc = t.match(/^(-|s)?include\s+(.+)$/);
    if (inc) {
      cur = [];
      if (depth >= 8) unknown('makefiles include each other too deeply to check');
      const opt = !!inc[1];
      // T335/T492 final review: the line is evaluated as make does while reading ($(wildcard …) is a glob, not a file
      // named `wildcard`); a name only known when make runs stops the analysis for `include` and, for `-include`
      // (make ignores a missing one), leaves a gap: nothing is remembered
      const ev = includeWords(inc[2]!.replace(/\s+#.*$/, ''), db, base);
      if (ev.computed) {
        if (!opt) unknown(`include ${inc[2]!.trim()} names a makefile only known when make runs`);
        gap(`${label}: -include ${inc[2]!.trim()} names makefiles only known when make runs`);
      }
      for (const g of ev.globs) globLog?.add(g);
      for (const w of ev.words) {
        // a relative name is looked up where make runs, then in the -I directories (and, as the analysis always did,
        // next to the including makefile): every candidate is logged for the fingerprint
        const cands = path.isAbsolute(w) ? [w] : [...new Set([base, dir, ...(db.incDirs ?? [])].map((d) => path.resolve(d, w)))];
        for (const c of cands) readLog?.add(c);
        // `include .env`: values only (secrets); never read into recipes or reasons, but in the fingerprint (logged above)
        if (/^\.env(?:\.|$)/.test(path.basename(w))) continue;
        const files = /[*?[]/.test(w) ? [...new Set(cands.flatMap((c) => globFiles(c)))] : [cands.find((c) => fs.existsSync(c)) ?? cands.find((c) => c === path.resolve(dir, w)) ?? cands[0]!];
        if (/[*?[]/.test(w)) for (const c of cands) globLog?.add(c);
        for (const f of files) parseMake(f, db, depth + 1, opt, base);
      }
      continue;
    }
    if (/^\s*(?:ifeq|ifneq|ifdef|ifndef|else|endif)\b/.test(line)) continue; // both branches count (union)
    if (/^\s*(?:export|unexport|vpath|override|undefine)\s*(?:$|[\w.%\s]+$)/.test(line) && !/=/.test(line)) continue;
    // VAR op value
    const asg = t.match(/^(?:(?:override|export|private|unexport)\s+)*([^\s:#=+?!]+)\s*(:::=|::=|:=|\?=|\+=|!=|=)\s*(.*)$/);
    if (asg) {
      cur = [];
      const [, name, op, value] = asg;
      if (name === '.RECIPEPREFIX') prefix = value ? value[0]! : '\t';
      else if (name === '.DEFAULT_GOAL') db.defaultGoal = value!.trim();
      if (op === '!=') {
        db.parseTime.push({ where: `${label} (run while make reads it)`, text: value! });
        setVar(db, name!, '=', `MAKEVAR_${name!.replace(/\W/g, '_')}`, label);
      } else setVar(db, name!, op!, value!, label);
      continue;
    }
    // targets: [target-specific assignment | deps] [; recipe]
    const m = line.match(/^([^:=#\t][^:=#]*?)\s*(::?|&::?)(?!=)\s*(.*)$/);
    if (!m) {
      cur = [];
      continue;
    }
    const targets = expandAll(m[1]!.trim(), db, 0).flatMap((x) => x.split(/\s+/)).filter(Boolean);
    let rest = m[3]!;
    const semi = rest.indexOf(';');
    const inline = semi >= 0 ? rest.slice(semi + 1).trim() : '';
    if (semi >= 0) rest = rest.slice(0, semi);
    rest = rest.replace(/#.*$/, '');
    // target- or pattern-specific variable `lint: EV = …` / `%.o: CFLAGS += …`: a possible value of the variable (union)
    const tsv = rest.match(/^\s*(?:(?:override|export|private)\s+)*([^\s:#=+?!]+)\s*(:::=|::=|:=|\?=|\+=|!=|=)\s*(.*)$/);
    if (tsv) {
      if (tsv[2] === '!=') db.parseTime.push({ where: `${label} target ${m[1]!.trim()}`, text: tsv[3]! });
      setVar(db, tsv[1]!, tsv[2] === '+=' ? '=' : tsv[2]!, tsv[3]!, `${label} target ${m[1]!.trim()}`);
      cur = [];
      continue;
    }
    if (targets.includes('.SECONDEXPANSION')) db.dynamic ??= `${label} enables .SECONDEXPANSION`;
    cur = [];
    // static pattern rule `objs: %.o: %.c`
    const staticPat = rest.match(/^([^:]*%[^:]*):(.*)$/);
    const deps = (staticPat ? staticPat[2]! : rest).trim().split(/\s+/).filter((x) => x && x !== '|');
    const patternTargets: string[] = [];
    const explicit: string[] = [];
    for (const x of targets) {
      const suffix2 = x.match(/^(\.[A-Za-z0-9_+-]+)(\.[A-Za-z0-9_+-]+)$/);
      const suffix1 = x.match(/^(\.[A-Za-z0-9_+-]+)$/);
      if (x.includes('%')) patternTargets.push(x);
      else if (x === '.DEFAULT') patternTargets.push('%');
      else if (suffix2 && !/^\.(?:PHONY|SUFFIXES|PRECIOUS|INTERMEDIATE|SECONDARY|DELETE_ON_ERROR|IGNORE|SILENT|EXPORT_ALL_VARIABLES|NOTPARALLEL|ONESHELL|POSIX|LOW_RESOLUTION_TIME|NOTINTERMEDIATE)$/.test(x)) {
        patternTargets.push(`%${suffix2[2]}`);
        deps.push(`%${suffix2[1]}`);
      } else if (suffix1 && !/^\.[A-Z_]+$/.test(x)) {
        patternTargets.push('%');
        deps.push(`%${suffix1[1]}`);
      } else explicit.push(x);
    }
    const shared = { lines: inline ? [inline] : ([] as string[]) };
    for (const p of patternTargets) {
      const pr: PatternRule = { target: p, deps, lines: shared.lines, where: `${label} rule ${p}` };
      db.patterns.push(pr);
    }
    if (staticPat) db.patterns.push({ target: staticPat[1]!.trim(), deps, lines: shared.lines, where: `${label} rule ${staticPat[1]!.trim()}` });
    for (const x of explicit) {
      if (!db.first && !x.startsWith('.')) db.first = x;
      const list = db.rules.get(x) ?? [];
      const r: MakeRule = { targets: explicit, deps: staticPat ? deps.map((d) => d.replace('%', x.replace(new RegExp(`^${staticPat[1]!.trim().split('%').map((q) => q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)')}$`), '$1'))) : deps, lines: shared.lines };
      list.push(r);
      db.rules.set(x, list);
    }
    cur.push(shared);
  }
}

/**
 * T335/T492 final review: the file names of an include line, as GNU make evaluates them while reading: variables (every
 * definition so far, a superset; CURDIR, MAKEFILE_LIST; an undefined one is only known when make runs: the environment decides it), substitution
 * references and the file-name functions (wildcard as a glob relative to where make runs, addprefix, addsuffix,
 * patsubst, subst, sort, strip, notdir, dir, basename, suffix, firstword, lastword, filter, filter-out, abspath,
 * realpath). Anything else (`$(shell …)`, `$(call …)`, an automatic variable, a `!=` value) cannot be told: `computed`.
 */
function includeWords(text: string, db: MakeDb, base: string): { words: string[]; globs: string[]; computed?: boolean } {
  const ev = { db, base, globs: [] as string[], budget: 20_000 };
  const alts = evalMake(text, ev, 0);
  const words = new Set<string>();
  for (const a of alts ?? []) for (const w of a.split(/\s+/)) if (w) words.add(w);
  if (!alts || [...words].some((w) => /MAKEVAR/.test(w))) return { words: [...words].filter((w) => !/MAKEVAR/.test(w)), globs: ev.globs, computed: true };
  return { words: [...words], globs: ev.globs };
}

type MakeEv = { db: MakeDb; base: string; globs: string[]; budget: number };
const MAX_INCLUDE_ALTS = 64;
const wordsOf = (s: string) => s.split(/\s+/).filter(Boolean);

/** Every value `text` can expand to (alternatives), or null when it cannot be told. */
function evalMake(text: string, ev: MakeEv, depth: number): string[] | null {
  if (depth > 32 || --ev.budget < 0) return null;
  let alts = [''];
  let i = 0;
  while (i < text.length) {
    const j = text.indexOf('$', i);
    if (j < 0) {
      alts = alts.map((a) => a + text.slice(i));
      break;
    }
    alts = alts.map((a) => a + text.slice(i, j));
    const c = text[j + 1];
    let inner: string;
    let next: number;
    if (c === '$') {
      alts = alts.map((a) => a + '$');
      i = j + 2;
      continue;
    }
    if (c === '(' || c === '{') {
      const close = c === '(' ? ')' : '}';
      let d = 0;
      let k = j + 1;
      for (; k < text.length; k++) {
        if (text[k] === c) d++;
        else if (text[k] === close && --d === 0) break;
      }
      if (k >= text.length) return null;
      inner = text.slice(j + 2, k);
      next = k + 1;
    } else if (c && /[A-Za-z_]/.test(c)) {
      inner = c;
      next = j + 2;
    } else return null; // $@ $< $^ … or a trailing $
    const vals = evalRef(inner, ev, depth);
    if (!vals) return null;
    const out: string[] = [];
    for (const a of alts) for (const v of vals) {
      if (!out.includes(a + v)) out.push(a + v);
      if (out.length > MAX_INCLUDE_ALTS) return null;
    }
    alts = out;
    i = next;
  }
  return alts;
}

/** Split function arguments at top-level commas. */
function makeArgs(s: string): string[] {
  const out: string[] = [];
  let d = 0;
  let cur = '';
  for (const ch of s) {
    if (ch === '(' || ch === '{') d++;
    else if (ch === ')' || ch === '}') d--;
    if (ch === ',' && d === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** make's `%` pattern match: the stem, or null. */
function makeStem(pattern: string, w: string): string | null {
  const i = pattern.indexOf('%');
  if (i < 0) return pattern === w ? '' : null;
  const pre = pattern.slice(0, i);
  const suf = pattern.slice(i + 1);
  return w.length >= pre.length + suf.length && w.startsWith(pre) && w.endsWith(suf) ? w.slice(pre.length, w.length - suf.length) : null;
}

function evalRef(inner: string, ev: MakeEv, depth: number): string[] | null {
  const fn = inner.match(/^([a-z-]+)[ \t]+([\s\S]*)$/);
  if (fn) {
    const args = makeArgs(fn[2]!);
    const each = (k: number) => evalMake(args[k] ?? '', ev, depth + 1);
    const combine = (lists: (string[] | null)[], f: (...xs: string[]) => string): string[] | null => {
      if (lists.some((l) => !l)) return null;
      let acc: string[][] = [[]];
      for (const l of lists as string[][]) {
        acc = acc.flatMap((xs) => l.map((x) => [...xs, x]));
        if (acc.length > MAX_INCLUDE_ALTS) return null;
      }
      return [...new Set(acc.map((xs) => f(...xs)))];
    };
    const perWord = (g: (w: string) => string) => combine([each(0)], (l) => wordsOf(l).map(g).join(' '));
    switch (fn[1]) {
      case 'wildcard': {
        const a = each(0);
        if (!a) return null;
        const out = new Set<string>();
        for (const alt of a) for (const w of wordsOf(alt)) {
          const abs = path.resolve(ev.base, w);
          ev.globs.push(abs);
          for (const m of globFiles(abs)) out.add(path.isAbsolute(w) ? m : path.relative(ev.base, m));
        }
        return [[...out].join(' ')];
      }
      case 'addprefix':
        return combine([each(0), each(1)], (p, l) => wordsOf(l).map((w) => p.trim() + w).join(' '));
      case 'addsuffix':
        return combine([each(0), each(1)], (s, l) => wordsOf(l).map((w) => w + s.trim()).join(' '));
      case 'patsubst':
        return combine([each(0), each(1), each(2)], (p, r, l) => wordsOf(l).map((w) => { const st = makeStem(p.trim(), w); return st === null ? w : r.trim().replace('%', st); }).join(' '));
      case 'subst':
        return combine([each(0), each(1), each(2)], (f, t, l) => (f ? l.split(f).join(t) : l));
      case 'sort':
        return combine([each(0)], (l) => [...new Set(wordsOf(l))].sort().join(' '));
      case 'strip':
        return combine([each(0)], (l) => wordsOf(l).join(' '));
      case 'notdir':
        return perWord((w) => w.slice(w.lastIndexOf('/') + 1));
      case 'dir':
        return perWord((w) => (w.includes('/') ? w.slice(0, w.lastIndexOf('/') + 1) : './'));
      case 'basename':
        return perWord((w) => w.replace(/\.[^./]*$/, ''));
      case 'suffix':
        return perWord((w) => (/\.[^./]*$/.exec(w)?.[0] ?? ''));
      case 'abspath':
      case 'realpath':
        return perWord((w) => path.resolve(ev.base, w));
      case 'firstword':
        return combine([each(0)], (l) => wordsOf(l)[0] ?? '');
      case 'lastword':
        return combine([each(0)], (l) => wordsOf(l).slice(-1)[0] ?? '');
      case 'filter':
      case 'filter-out':
        return combine([each(0), each(1)], (p, l) => wordsOf(l).filter((w) => wordsOf(p).some((x) => makeStem(x, w) !== null) === (fn[1] === 'filter')).join(' '));
      default:
        return null; // shell, call, eval, foreach, if, value, origin, file …: only known when make runs
    }
  }
  // a substitution reference `$(OBJS:.o=.d)` / `$(SRC:%.c=%.d)`
  const sr = inner.match(/^([^:=\s]+):([^=]*)=(.*)$/);
  if (sr) {
    const vals = evalRef(sr[1]!, ev, depth + 1);
    if (!vals) return null;
    const from = sr[2]!.includes('%') ? sr[2]! : `%${sr[2]}`;
    const to = sr[3]!.includes('%') ? sr[3]! : `%${sr[3]}`;
    return [...new Set(vals.map((v) => wordsOf(v).map((w) => { const st = makeStem(from, w); return st === null ? w : to.replace('%', st); }).join(' ')))];
  }
  // a variable (its name may be computed: `$($(X)_MK)`)
  const names = /\$/.test(inner) ? evalMake(inner, ev, depth + 1) : [inner];
  if (!names) return null;
  const out: string[] = [];
  for (const name of names) {
    let vals: string[];
    if (name === 'MAKEFILE_LIST') vals = [ev.db.files.map((f) => path.relative(ev.base, f) || f).join(' ')];
    else if (/^[@<^?*+|%][DF]?$/.test(name)) return null;
    else if (ev.db.vars.has(name)) {
      vals = [];
      for (const v of ev.db.vars.get(name)!) {
        const e = evalMake(v, ev, depth + 1);
        if (!e) return null;
        vals.push(...e);
      }
    } else return null; // not defined by the makefiles or the line: the environment make runs in decides it
    for (const v of vals) if (!out.includes(v)) out.push(v);
    if (out.length > MAX_INCLUDE_ALTS) return null;
  }
  return out;
}

/**
 * Every expansion of a make text: `$(VAR)` / `${VAR}` / `$V` replaced by each of its definitions (command-line and
 * environment values, the makefile's definitions, make's defaults), recursively; automatic variables (`$@ $< $^`) and
 * undefined variables become plain words; a function call `$(fn args)` keeps its argument text visible (`$(shell curl
 * …)` is judged as `curl …`, other functions as `fn arg1 ; arg2 …`) AND, as further alternatives, the values of the
 * variables its arguments name (`$(value V)`, `$(call V,…)`, `$(eval $(V))`, `$(foreach x,$(L),…)`); `$$` is the
 * shell's `$`.
 */
let expandBudget = 0;
function expandAll(text: string, db: MakeDb, depth: number): string[] {
  // `depth` counts substitutions along one expansion (a self-referencing variable never ends: GNU make refuses it too);
  // the budget bounds the work of one top-level expansion. Either limit reached: unknown (fail closed)
  if (depth === 0) expandBudget = 200_000;
  if (depth > 400 || --expandBudget < 0) unknown('make variables expand too deeply or into too many forms to check');
  const m = text.match(/\$(?:\(([^()$]*)\)|\{([^{}$]*)\}|([A-Za-z_@<^?*+|%0-9]))/);
  if (!m) return [text.replace(/\$\$/g, '$')];
  // `$$` before the match is literal: protect it
  const dd = text.indexOf('$$');
  if (dd >= 0 && dd < m.index!) return expandAll(text.slice(dd + 2), db, depth).map((t) => text.slice(0, dd) + '$' + t);
  const inner = (m[1] ?? m[2] ?? m[3])!;
  const pre = text.slice(0, m.index);
  const post = text.slice(m.index! + m[0].length);
  let alts: string[];
  const fn = inner.match(/^([a-z-]+)\s+([\s\S]*)$/);
  if (fn) {
    // the argument text stays visible, each argument as its own command (`$(if c,rm -rf /,…)` → `if c ; rm -rf / ; …`)
    alts = [fn[1] === 'shell' ? fn[2]! : `${fn[1]} ${fn[2]!.split(',').join(' ; ')}`];
    for (const w of fn[2]!.split(/[\s,]+/)) if (w && db.vars.has(w)) alts.push(...db.vars.get(w)!);
  } else if (/^[@<^?*+|%0-9]$/.test(inner) || /^[@<^?*+|%][DF]$/.test(inner)) alts = ['MAKEVAR'];
  else if (/^[^:=\s]+:[^=]*=/.test(inner)) {
    // a substitution reference `$(OBJS:.o=.d)` / `$(SRC:%.c=%.o)`: the variable's words with the suffix replaced
    const [, v, from, to] = inner.match(/^([^:]+):([^=]*)=(.*)$/)!;
    const pct = (x: string) => (x.includes('%') ? x : `%${x}`);
    const re = new RegExp(`^${pct(from!).split('%').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('(.*)')}$`);
    alts = expandAll(`$(${v})`, db, depth + 1).map((val) => val.split(/\s+/).map((w) => (re.test(w) ? w.replace(re, pct(to!).replace('%', '$1')) : w)).join(' '));
  } else if (db.vars.has(inner)) alts = db.vars.get(inner)!;
  else alts = [`MAKEVAR_${inner.replace(/\W/g, '_')}`];
  const out: string[] = [];
  for (const a of alts) {
    for (const x of expandAll(pre + a + post, db, depth + 1)) {
      if (!out.includes(x)) out.push(x);
      if (out.length > MAX_ALTERNATIVES) unknown('a make recipe has too many possible expansions to check');
    }
  }
  return out;
}

/** GNU make's options: exactly known, with how they take a value. */
const MAKE_ARG_SHORT = new Set(['C', 'f', 'I', 'o', 'W', 'E']);
const MAKE_OPT_NUM_SHORT = new Set(['j', 'l']);
const MAKE_FLAG_SHORT = new Set(['b', 'm', 'B', 'd', 'e', 'i', 'k', 'L', 'n', 'p', 'q', 'r', 'R', 's', 'S', 't', 'v', 'w', 'h']);
const MAKE_ARG_LONG = new Set(['--directory', '--file', '--makefile', '--include-dir', '--old-file', '--assume-old', '--new-file', '--assume-new', '--what-if', '--eval', '--jobserver-style', '--jobserver-auth', '--shuffle']);
const MAKE_FLAG_LONG = new Set(['--always-make', '--environment-overrides', '--ignore-errors', '--keep-going', '--no-keep-going', '--stop', '--check-symlink-times', '--just-print', '--dry-run', '--recon', '--print-data-base', '--question', '--no-builtin-rules', '--no-builtin-variables', '--silent', '--quiet', '--no-silent', '--touch', '--trace', '--version', '--print-directory', '--no-print-directory', '--warn-undefined-variables', '--help', '--jobs', '--load-average', '--max-load', '--debug', '--output-sync', '--shuffle']);

interface MakeCall {
  dir: string;
  files: string[];
  targets: string[];
  overrides: Map<string, string>;
  /** The options are not all exactly known: judge every recipe of every makefile. */
  loose?: string;
  /** Directories and files named by option values (the fallback reads them too). */
  named: string[];
  extraMakefiles: string[];
  /** `-I` / `--include-dir` directories. */
  incDirs: string[];
}

function parseMakeArgs(argv0: string[], dir: string, env: string[]): MakeCall {
  const call: MakeCall = { dir, files: [], targets: [], overrides: new Map(), named: [], extraMakefiles: [], incDirs: [] };
  let argv = argv0;
  // MAKEFLAGS / GNUMAKEFLAGS / MFLAGS hold options (old style without the dash: `kj4`); MAKEFILES names makefiles read first
  for (const e of env) {
    const m = e.match(/^([A-Za-z_][\w.]*)=([\s\S]*)$/);
    if (!m) continue;
    const v = m[2]!.replace(/^(["'])([\s\S]*)\1$/, '$2');
    const words = v.trim().split(/\s+/).filter(Boolean);
    if (/^(?:MAKEFLAGS|GNUMAKEFLAGS|MFLAGS)$/.test(m[1]!)) {
      if (computed(v)) unknown(`${m[1]} is only known when make runs`);
      if (words[0] && !words[0].startsWith('-') && !words[0].includes('=')) words[0] = `-${words[0]}`;
      argv = [argv[0]!, ...words, ...argv.slice(1)];
    } else if (m[1] === 'MAKEFILES') {
      if (computed(v)) unknown('MAKEFILES is only known when make runs');
      call.extraMakefiles.push(...words);
    } else if (m[1] === 'SHELL' || m[1] === '.SHELLFLAGS') {
      // the environment's SHELL is not used by GNU make for recipes, but a value it imports (with -e) could be
      if (m[1] === '.SHELLFLAGS' ? v.trim() && !STANDARD_FLAGS.test(v) : !STANDARD_SHELL.test(v.trim())) call.loose ??= `${m[1]} in the environment`;
    } else call.overrides.set(m[1]!, v); // environment variables are make variables too
  }
  const setDir = (v: string) => {
    if (computed(v)) unknown(`make -C ${v} runs in a directory only known at run time`);
    call.dir = path.resolve(call.dir, v);
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') {
      for (const x of argv.slice(i + 1)) {
        const asg = x.match(/^([^\s=:+?!]+)\s*(?:::?|:::|\+|\?|!)?=([\s\S]*)$/);
        if (asg) call.overrides.set(asg[1]!, asg[2]!);
        else call.targets.push(x);
      }
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = eq < 0 ? a : a.slice(0, eq);
      const takes = MAKE_ARG_LONG.has(name);
      if (!takes && !MAKE_FLAG_LONG.has(name)) {
        // T335 r3: GNU make accepts any unambiguous prefix (`--dir=tools`): not modelled, so every makefile counts
        call.loose ??= `make ${name} is not an option the floor models exactly`;
        if (eq >= 0) call.named.push(a.slice(eq + 1));
        else if (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('-')) call.named.push(argv[i + 1]!);
        continue;
      }
      const val = eq < 0 ? (takes ? argv[++i] : undefined) : a.slice(eq + 1);
      if (name === '--eval') unknown('make --eval runs makefile text from the command line');
      if (name === '--directory' && val !== undefined) setDir(val);
      if ((name === '--file' || name === '--makefile') && val !== undefined) call.files.push(val);
      if (name === '--include-dir' && val !== undefined) call.incDirs.push(val);
      if (val !== undefined) call.named.push(val);
      continue;
    }
    if (a.startsWith('-') && a.length > 1) {
      // a cluster of short options: the first that takes an argument takes the rest of the word, or the next word
      for (let k = 1; k < a.length; k++) {
        const c = a[k]!;
        if (MAKE_ARG_SHORT.has(c)) {
          const val = k + 1 < a.length ? a.slice(k + 1) : argv[++i];
          if (val !== undefined) {
            if (c === 'E') unknown('make -E runs makefile text from the command line');
            if (c === 'C') setDir(val);
            if (c === 'f') call.files.push(val);
            if (c === 'I') call.incDirs.push(val);
            call.named.push(val);
          }
          break;
        }
        if (MAKE_OPT_NUM_SHORT.has(c)) {
          if (k + 1 < a.length) break; // -j4, -l2.5
          if (argv[i + 1] !== undefined && /^\d+(?:\.\d+)?$/.test(argv[i + 1]!)) i++; // -j 4; `-j lint`: lint is a target
          break;
        }
        if (c === 'O') break; // -O[type]: attached only
        if (!MAKE_FLAG_SHORT.has(c)) {
          call.loose ??= `make -${c} is not an option the floor models exactly`;
          break;
        }
      }
      continue;
    }
    const asg = a.match(/^([^\s=:+?!]+)\s*(?:::?|:::|\+|\?|!)?=([\s\S]*)$/);
    if (asg) {
      call.overrides.set(asg[1]!, asg[2]!);
      continue;
    }
    call.targets.push(a);
  }
  if (call.files.includes('-')) unknown('make -f - reads its makefile from input');
  return call;
}

/** The makefile make reads in `dir` by default (GNUmakefile, makefile, Makefile: the first that exists). */
function defaultMakefile(dir: string): string | null {
  for (const f of MAKEFILES) {
    try {
      if (fs.statSync(path.join(dir, f)).isFile()) return path.join(dir, f);
    } catch {
      /* absent */
    }
  }
  return null;
}

/** Does a make pattern (`%.o`, `%`, `lib%.a`) match a name; the stem when it does. */
function patternStem(pattern: string, name: string): string | null {
  const i = pattern.indexOf('%');
  if (i < 0) return pattern === name ? '' : null;
  const pre = pattern.slice(0, i);
  const suf = pattern.slice(i + 1);
  // a pattern without a slash matches the file name part (make's directory rule)
  const n = pattern.includes('/') ? name : name.slice(name.lastIndexOf('/') + 1);
  return n.length >= pre.length + suf.length && n.startsWith(pre) && n.endsWith(suf) ? n.slice(pre.length, n.length - suf.length) : null;
}

/** Recipes of one make invocation (exact) or, with `all`, of every rule of the makefiles. */
function makeRecipes(call: MakeCall, makefiles: string[], label: string, all: boolean): { bodies: ScriptBody[]; db: MakeDb } {
  const db = newDb();
  db.incDirs = call.incDirs.map((d) => path.resolve(call.dir, d));
  db.vars.set('CURDIR', [call.dir]);
  for (const [k, v] of call.overrides) {
    db.vars.set(k, [v]);
    if (k === 'SHELL' || k === '.SHELLFLAGS') setVar(db, k, '=', v, 'the command line');
  }
  const overridden = new Set(call.overrides.keys());
  // command-line values win over the makefile's, but a makefile `override` may still apply: both are alternatives
  for (const f of call.extraMakefiles) parseMake(path.resolve(call.dir, f), db, 1, true, call.dir);
  for (const f of makefiles) parseMake(f, db, 0, false, call.dir);
  for (const k of overridden) if (!db.vars.get(k)?.includes(call.overrides.get(k)!)) db.vars.set(k, [call.overrides.get(k)!, ...(db.vars.get(k) ?? [])]);
  // a swap is recorded with the program it names (every possible value of SHELL; words of .SHELLFLAGS that are not
  // options name files, `--rcfile x`); the recipes are still collected (final review, T410)
  if (db.shellSwap) swap(`${db.shellSwap}, which replaces the program every recipe runs under`);
  for (const sh of expandAll('$(SHELL)', db, 0)) {
    if (STANDARD_SHELL.test(sh.trim())) continue;
    const prog = sh.trim().split(/\s+/)[0] ?? '';
    // a definition that calls a function (`SHELL = $(shell which sh)`) is only known when make runs
    const fnCall = (db.vars.get('SHELL') ?? []).some((v) => /\$[({][a-z-]+[ \t]/.test(v));
    const r = /MAKEVAR/.test(sh) || fnCall ? { files: [], unresolved: `SHELL = ${sh} is only known when make runs` } : refFiles(prog, [call.dir], 'program');
    swap(`the makefile runs every recipe with SHELL = ${sh}`, r.files, r.unresolved);
  }
  for (const fl of expandAll('$(.SHELLFLAGS)', db, 0)) {
    if (!fl.trim() || /^MAKEVAR/.test(fl) || STANDARD_FLAGS.test(fl)) continue;
    const files: string[] = [];
    let unresolved: string | undefined = /MAKEVAR/.test(fl) ? `.SHELLFLAGS = ${fl} is only known when make runs` : undefined;
    for (const w of fl.trim().split(/\s+/)) {
      if (w.startsWith('-') || w.startsWith('+')) continue;
      const r = refFiles(w, [call.dir], 'file');
      files.push(...r.files);
      unresolved ??= r.unresolved;
    }
    swap(`the makefile runs every recipe with .SHELLFLAGS = ${fl}`, files, unresolved);
  }
  const out: ScriptBody[] = [];
  const recipe = (where: string, lines: string[]) => {
    const text = lines.filter(Boolean).join('\n');
    if (!text) return;
    // (a recipe prefix `@ - +` can come from a variable too: `$(CHECKOUT,v)` is `+$(if …)`)
    for (const body of expandAll(text, db, 0)) out.push({ where, body: body.replace(/^[\s@+-]+/gm, ''), cwd: call.dir });
    if (out.length > MAX_BODIES) unknown(`the makefiles have more than ${MAX_BODIES} recipes to check`);
  };
  for (const p of db.parseTime) for (const body of expandAll(p.text, db, 0)) out.push({ where: p.where, body, cwd: call.dir });
  const builtins: PatternRule[] = MAKE_BUILTIN_RULES.map((r) => ({ ...r, where: `make's built-in rule ${r.target}: ${r.deps.join(' ')}` }));
  const patterns = [...db.patterns, ...builtins];
  const want = call.targets.length ? call.targets : db.defaultGoal ? db.defaultGoal.split(/\s+/).filter(Boolean) : db.first ? [db.first] : [];
  if (all || db.dynamic || want.some((t) => /[$%*?[]/.test(t))) {
    for (const [t, rs] of db.rules) for (const r of rs) recipe(`${label} target "${t}"`, r.lines);
    for (const p of patterns) recipe(p.where, p.lines);
    return { bodies: out, db };
  }
  // the goals, the makefiles (make remakes them first) and everything they need, through explicit and implicit rules
  const seen = new Set<string>();
  const usedPatterns = new Set<PatternRule>();
  let unresolved = false;
  const queue: string[] = [];
  const push = (n: string) => {
    for (const x of expandAll(n, db, 0).flatMap((y) => y.split(/\s+/)).filter(Boolean)) {
      if (/MAKEVAR/.test(x)) unresolved = true;
      else if (!seen.has(x)) {
        seen.add(x);
        queue.push(x);
      }
    }
  };
  for (const t of [...want, ...db.remake]) push(t);
  while (queue.length) {
    if (seen.size > 4096) unknown('the makefiles need more targets than can be checked');
    const t = queue.shift()!;
    for (const r of db.rules.get(t) ?? []) {
      for (const d of r.deps) push(d);
      recipe(`${label} target "${t}"`, r.lines);
    }
    for (const p of patterns) {
      const stem = patternStem(p.target, t);
      if (stem === null) continue;
      if (!usedPatterns.has(p)) {
        usedPatterns.add(p);
        recipe(p.where, p.lines);
      }
      // chained implicit rules: the prerequisites the rule would need are names too (bounded by `seen`)
      if (p.target !== '%' || seen.size < 256) for (const d of p.deps) if (d.includes('%')) push(d.replace('%', stem));
    }
  }
  if (unresolved) for (const p of patterns) if (!usedPatterns.has(p)) recipe(p.where, p.lines);
  return { bodies: out, db };
}

function makeBodies(argv: string[], dir: string, env: string[], inv: Inventory): ScriptBody[] {
  if (argv.length === 2 && /^(?:--version|-v|--help|-h)$/.test(argv[1]!)) return [];
  const call = parseMakeArgs(argv, dir, env);
  const label = (f: string) => rel(dir, f);
  if (call.loose) {
    // every makefile of the inventory and any named by an option value: every recipe of each
    if (inv.incomplete) unknown(inv.incomplete);
    const files = new Set<string>();
    for (const [d, names] of inv.files) for (const f of MAKEFILES) if (names.has(f)) files.add(path.join(d, f));
    for (const v of call.named) {
      if (computed(v)) unknown(`make option value ${v} is only known when make runs`);
      for (const base of [dir, call.dir]) {
        const p = path.resolve(base, v);
        const mf = defaultMakefile(p);
        if (mf) files.add(mf);
        try {
          if (fs.statSync(p).isFile()) files.add(p);
        } catch {
          /* not a file */
        }
      }
    }
    const dm = defaultMakefile(call.dir);
    if (dm) files.add(dm);
    const out: ScriptBody[] = [];
    for (const f of files) out.push(...makeRecipes({ ...call, dir: path.dirname(f) }, [f], label(f), true).bodies);
    return out;
  }
  const files = call.files.length ? call.files.map((f) => path.resolve(call.dir, f)) : [defaultMakefile(call.dir)].filter((f): f is string => !!f);
  if (!files.length) return [];
  return makeRecipes(call, files, label(files[0]!), false).bodies;
}

// ------------------------------------------------------------ just / task: every line of every recipe file

function lineBodies(files: string[], kind: 'just' | 'task', cwdOf: (f: string) => string): ScriptBody[] {
  const out: ScriptBody[] = [];
  for (const f of files) {
    const text = readSmall(f);
    if (text === null) continue;
    for (const raw of text.split(/\r?\n/)) {
      let line = raw.trim();
      if (!line || (line.startsWith('#') && !line.startsWith('#!'))) continue;
      if (kind === 'just') {
        const set = line.match(/^set\s+(shell|windows-shell|script-interpreter|windows-powershell)\s*:?=\s*(.*)$/);
        if (set && !(set[1] === 'shell' && /^\[\s*["'](?:(?:\/usr)?\/bin\/)?(?:sh|bash|zsh|dash)["']\s*(?:,\s*["']-[a-z]+["']\s*)*\]$/.test(set[2]!.trim()))) {
          // the program is the list's first string (`set shell := ["./x", "-c"]`); `windows-powershell := true` names none here
          const prog = valueStrings(set[2]!)[0];
          const r = set[1] === 'windows-powershell' ? { files: [] } : prog ? refFiles(prog, [path.dirname(f), ...new Set(files.map((x) => path.dirname(x)))], 'program') : { files: [], unresolved: `${set[2]} cannot be read` };
          swap(`${f} sets ${set[1]} := ${set[2]}, which replaces the program its recipes run under`, r.files, r.unresolved);
        }
        line = line.replace(/^[@-]+/, '');
      } else line = line.replace(/^-\s+/, '').replace(/^(?:cmd|cmds|sh|task)\s*:\s*/, '').replace(/^["']|["']$/g, '');
      if (line) out.push({ where: `${path.basename(f)} line`, body: line, cwd: cwdOf(f) });
      if (out.length > MAX_BODIES) unknown(`${kind} recipe files have more than ${MAX_BODIES} lines to check`);
    }
  }
  return out;
}

// ------------------------------------------------------------ the command line

/** Programs whose project code is followed. */
const PMS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const RUNNERS = new Set([...PMS, 'npx', 'pnpx', 'bunx', 'corepack', 'node', 'nodejs', 'npm-run-all', 'npm-run-all2', 'run-s', 'run-p', 'concurrently', 'turbo', 'lerna', 'make', 'gmake', 'just', 'task', 'go-task']);
/** A cheap pre-check: the text names one of the runners somewhere (case-insensitive: program names are lower-cased by the normaliser). */
const RUNNER_WORD = /(?:npm|pnpm|yarn|bun|npx|pnpx|bunx|corepack|node|nodejs|run-[sp]|concurrently|turbo|lerna|make|just|task)/i;

/**
 * The project code the command line would run, as bodies. `cwd` is where the line runs, `root` the workspace (for
 * the inventory). Returns `unknown` when what runs cannot be determined (the caller fails closed).
 */
export function scriptBodies(command: string, cwd: string, root = cwd, depth = 0): Bodies {
  if (!RUNNER_WORD.test(command.replace(/["'\\]/g, ""))) return { bodies: [] };
  let n;
  try {
    n = normalizeCommand(command);
  } catch {
    return { bodies: [], unknown: 'the command cannot be parsed to find what it runs' };
  }
  const out: ScriptBody[] = [];
  const swaps: Swap[] = [];
  swapStack.push(swaps);
  // a swap found before the analysis stopped keeps its place as the reason (as when swaps stopped it)
  const done = (u?: string): Bodies => {
    const uniq = [...new Map(swaps.map((s) => [`${s.why}\0${s.files.join('\0')}\0${s.unresolved ?? ''}`, s])).values()];
    const why = uniq[0]?.why ?? u;
    return { bodies: dedupe(out), ...(why ? { unknown: why } : {}), ...(uniq.length ? { swaps: uniq } : {}), ...(uniq.length && !u ? { onlySwaps: true } : {}) };
  };
  try {
    if (depth > 4) unknown('shells nested too deeply to find what they run');
    let invCache: Inventory | undefined;
    const invOf = () => (invCache ??= inventory(root));
    // every directory the shell may be in at this point: cd/pushd/popd, subshells and `env -C` only add to the set
    const dirs = new Set<string>([cwd]);
    const lineEnv = n.commands.flatMap((c) => [...(c.head ?? []).filter((w) => /^[A-Za-z_]\w*=/.test(w)), ...(/^(?:export|declare|typeset|readonly|local)$/.test(c.argv[0] ?? '') ? c.argv.slice(1).filter((w) => /^[A-Za-z_]\w*=/.test(w)) : [])]);
    const addTo = (to: string | undefined, from: Set<string>) => {
      if (to === undefined || to === '') return;
      if (computed(to) || /^~[+-]|^[+-]\d+$/.test(to)) unknown(`the command changes to a directory only known at run time (${to}), so what it runs there cannot be checked`);
      if (process.env.CDPATH && !/^(?:\/|\.\.?(?:\/|$)|~)/.test(to)) unknown('CDPATH can send a relative cd anywhere');
      if (to === '-') return; // the previous directory: already in the set
      for (const d of [...from]) dirs.add(to === '~' ? os.homedir() : to.startsWith('~/') ? path.join(os.homedir(), to.slice(2)) : path.resolve(d, to));
    };
    if (lineEnv.some((w) => /^CDPATH=/.test(w))) unknown('CDPATH can send a relative cd anywhere');
    for (const c of n.commands) {
      let raw = c.rawArgv?.length ? c.rawArgv : c.argv;
      const head = c.head ?? [];
      // the shell analysis unwraps package-manager exec forms (`pnpm -r exec`, `npx`, `yarn dlx`, `bunx` …) into the
      // command they run, keeping the wrapper words in `head`; their workspace options (-r, --filter, -ws …) make the
      // command run in every package directory, so judge the whole exec form again
      const pm = head.findIndex((w) => /^(?:npm|npx|pnpm|pnpx|yarn|bun|bunx|corepack)$/.test(path.basename(w)));
      if (pm >= 0) raw = [...head.slice(pm), ...raw];
      // directories a wrapper runs the program in (`env -C DIR`, `env --chd=DIR`, `sudo -D DIR` …), as the wrappers'
      // own option grammar read them (SimpleCommand.chdir; getopt_long prefixes included)
      for (const to of c.chdir ?? []) addTo(to, new Set(dirs));
      const prog0 = raw[0];
      if (!prog0) continue;
      if (prog0 === 'cd' || prog0 === 'pushd') {
        const to = raw.slice(1).find((x) => !/^-[LPe@n]+$/.test(x) && x !== '--');
        addTo(to ?? (prog0 === 'cd' ? '~' : '-'), new Set(dirs));
        continue;
      }
      // T335 r3: code this command hands to a shell (`sh -c "make lint"`, `eval`, `$(…)`) runs where the shell is NOW,
      // after the cd's before it: judged in every directory of the set
      for (const inner of c.inner ?? []) {
        if (!RUNNER_WORD.test(inner.replace(/["'\\]/g, ""))) continue;
        for (const d of [...dirs]) {
          const sub = scriptBodies(inner, d, root, depth + 1);
          out.push(...sub.bodies);
          swaps.push(...(sub.swaps ?? []));
          if (sub.unknown && !sub.onlySwaps) unknown(sub.unknown);
        }
      }
      if (!RUNNERS.has(prog0)) continue;
      const inv = invOf();
      // `corepack yarn …`, `corepack pnpm@9 …` run the package manager itself
      if (prog0 === 'corepack') {
        if (!raw[1] || !/^(?:npm|pnpm|yarn|npx|pnpx)(?:@\S*)?$/.test(raw[1])) continue;
        raw = [raw[1].replace(/@.*$/, ''), ...raw.slice(2)];
      }
      // `npx`, `pnpx`, `bunx` run a package binary: `npm exec`
      if (/^(?:npx|pnpx|bunx)$/.test(raw[0]!)) raw = [raw[0] === 'pnpx' ? 'pnpm' : raw[0] === 'bunx' ? 'bun' : 'npm', 'exec', ...raw.slice(1)];
      // words only known at run time (`… | xargs npm run`, `parallel make ::: …`): a computed word, so every script /
      // every recipe counts
      if (c.runtimeArgs || (c.wrappers ?? []).some((w) => /^(?:xargs|parallel|gxargs)$/.test(w))) raw = [...raw, '$RUNTIME_ARGS'];
      const prog = raw[0]!;
      const env = [...new Set([...head.filter((w) => /^[A-Za-z_]\w*=/.test(w)), ...lineEnv])];
      const where = [...dirs];
      for (const d of where) if (!inv.files.has(d)) addDir(inv, d);
      if (PMS.has(prog)) out.push(...pmBodies(prog as Tool, raw, where, env, inv));
      else if (prog === 'node' || prog === 'nodejs') {
        const i = raw.findIndex((a) => a === '--run' || a.startsWith('--run='));
        if (i >= 0) {
          const name = raw[i]!.startsWith('--run=') ? raw[i]!.slice(6) : raw[i + 1];
          if (name !== undefined) out.push(...namedScripts(allManifests(inv, where), computed(name) ? 'all' : new Set([name]), cwd));
        }
      } else if (['npm-run-all', 'npm-run-all2', 'run-s', 'run-p', 'turbo', 'lerna'].includes(prog)) {
        const ms = allManifests(inv, where);
        const words = raw.slice(1).filter((a) => !a.startsWith('-'));
        const pats = words.map((w) => w.replace(/^(?:npm|pnpm|yarn|bun):/, ''));
        const ex = raw.indexOf('exec');
        if ((prog === 'lerna' && ex >= 0) || words.some(computed)) {
          if (ex >= 0) out.push(...execIn(raw.slice(ex + 1).filter((w) => w !== '--').map(shellQuote).join(' '), ms, where, `${prog} exec`));
          if (words.some(computed)) out.push(...namedScripts(ms, 'all', cwd));
        }
        out.push(...namedScripts(ms, matchNames(ms, pats), cwd));
      } else if (prog === 'concurrently') {
        const ms = allManifests(inv, where);
        for (const w of raw.slice(1).filter((a) => !a.startsWith('-'))) {
          const s = w.match(/^(?:npm|pnpm|yarn|bun):(.+)$/);
          if (s) out.push(...namedScripts(ms, matchNames(ms, [s[1]!]), cwd));
          else for (const d of where) out.push({ where: 'concurrently command', body: w, cwd: d });
        }
      } else if (prog === 'make' || prog === 'gmake') {
        for (const d of where) out.push(...makeBodies(raw, d, env, inv));
      } else if (prog === 'just' || prog === 'task' || prog === 'go-task') {
        if (raw.length === 2 && /^(?:--version|-V|--help|-h|--list|-l|--list-all|-a|--summary)$/.test(raw[1]!)) continue;
        if (inv.incomplete) unknown(inv.incomplete);
        const names = prog === 'just' ? JUSTFILES : TASKFILES;
        const is = (n: string) => (prog === 'just' ? isJustfile(n) : names.includes(n));
        /** the recipe files in a directory (just: any casing, T493 final review) */
        const recipeFiles = (x: string) => {
          if (prog !== 'just') return names.filter((f) => fs.existsSync(path.join(x, f)));
          try {
            return fs.readdirSync(x).filter(isJustfile);
          } catch {
            return [];
          }
        };
        const files = new Set<string>();
        for (const [d, ns] of inv.files) for (const f of ns) if (is(f)) files.add(path.join(d, f));
        for (const d of where) for (let x = d, k = 0; k < 64; x = path.dirname(x), k++) {
          for (const f of recipeFiles(x)) files.add(path.join(x, f));
          if (path.dirname(x) === x) break;
        }
        for (let k = 1; k < raw.length; k++) {
          const a = raw[k]!;
          const v = /^(?:--justfile|-f|--taskfile|-t|--dir|-d|--working-directory)$/.test(a) ? raw[k + 1] : a.match(/^--(?:justfile|taskfile|dir|working-directory)=(.*)$/)?.[1];
          if (v === undefined) continue;
          if (computed(v)) unknown(`${prog} ${a} names a file only known at run time`);
          for (const d of where) {
            const p = path.resolve(d, v);
            if (fs.existsSync(p) && fs.statSync(p).isFile()) files.add(p);
            else for (const f of recipeFiles(p)) files.add(path.join(p, f));
          }
        }
        out.push(...lineBodies([...files], prog === 'just' ? 'just' : 'task', (f) => path.dirname(f)));
      }
      if (out.length > MAX_BODIES) unknown(`the command runs more than ${MAX_BODIES} scripts`);
    }
  } catch (e) {
    if (e instanceof Unknown) return done(e.message);
    throw e;
  } finally {
    swapStack.pop();
  }
  return done();
}

function dedupe(out: ScriptBody[]): ScriptBody[] {
  const seen = new Set<string>();
  return out.filter((b) => !seen.has(`${b.cwd}\0${b.body}`) && !!seen.add(`${b.cwd}\0${b.body}`));
}

/** Script names matching npm-run-all style patterns (`lint:*` is one `:`-level, `lint:**` any) across the manifests. */
function matchNames(ms: Manifest[], pats: string[]): Set<string> {
  const out = new Set<string>(pats);
  for (const m of ms) for (const n of Object.keys(m.scripts)) if (pats.some((w) => n === w || picomatch.isMatch(n.replace(/:/g, '/'), w.replace(/:/g, '/')))) out.add(n);
  const hooked = new Set<string>();
  withHooks(out, hooked);
  return hooked;
}

/** The scripts named `names` ('all': every script) of every manifest. */
function namedScripts(ms: Manifest[], names: Set<string> | 'all', cwd: string): ScriptBody[] {
  const out: ScriptBody[] = [];
  for (const m of ms) for (const [k, v] of Object.entries(m.scripts)) if (names === 'all' || names.has(k)) out.push({ where: `${rel(cwd, path.join(m.dir, MANIFEST))} script "${k}"`, body: v, cwd: m.dir });
  return out;
}

/** A command line an exec form runs, in every directory it may run in (each manifest directory and the shell's). */
function execIn(line: string, ms: Manifest[], where: string[], label: string): ScriptBody[] {
  if (!line.trim()) return [];
  return [...new Set([...where, ...ms.map((m) => m.dir)])].map((d) => ({ where: label, body: line, cwd: d }));
}

function pmBodies(tool: Tool, argv: string[], where: string[], env: string[], inv: Inventory): ScriptBody[] {
  if (argv.length === 2 && /^(?:--version|-v|-V|--help|-h)$/.test(argv[1]!) && tool !== 'yarn') return [];
  const e = envHit(env, where);
  if (e) unknown(e);
  const ms0 = allManifests(inv, where);
  const scripts = new Set(ms0.flatMap((m) => Object.keys(m.scripts)));
  const run = analysePm(tool, argv, scripts);
  // directories and local packages named by option values or install words (`--prefix x`, `npm i ./pkg`)
  const extra: string[] = [];
  for (const p of run.paths) {
    const spec = p.replace(/^(?:[\w@./-]+@)?(?:file|link|portal|workspace):/, '');
    if (computed(spec)) unknown(`${tool} is pointed at ${p}, only known when it runs`);
    for (const d of where) {
      const abs = path.resolve(d, spec.replace(/^~(?=\/|$)/, os.homedir()));
      try {
        if (fs.statSync(abs).isDirectory()) extra.push(abs);
      } catch {
        /* not a directory */
      }
    }
  }
  for (const d of extra) addDir(inv, d);
  const ms = extra.length ? allManifests(inv, [...where, ...extra]) : ms0;
  // settings that swap the program, wherever they are (every inventory directory, the shell's directories and parents)
  const cfgDirs = new Set<string>([...inv.files.keys()].filter((d) => [...CONFIGS].some((c) => inv.files.get(d)!.has(c))));
  for (const d of [...where, ...extra]) for (let x = d, k = 0; k < 64; x = path.dirname(x), k++) {
    if (x === inv.root || !x.startsWith(inv.root + path.sep)) cfgDirs.add(x);
    if (x === inv.root || path.dirname(x) === x) break;
  }
  for (const m of ms) cfgDirs.add(m.dir);
  // T492: HOME / XDG_CONFIG_HOME set on the line point the tool at another user configuration (~/.npmrc, ~/.yarnrc …)
  for (const e of env) {
    const m = e.match(/^(HOME|XDG_CONFIG_HOME|PREFIX)=([\s\S]*)$/);
    if (!m) continue;
    const v = m[2]!.replace(/^(["'])([\s\S]*)\1$/, '$2');
    if (computed(v)) unknown(`${m[1]} is only known when the command runs, so the configuration ${tool} reads cannot be checked`);
    for (const d of where) {
      const base = path.resolve(d, v.replace(/^~(?=\/|$)/, os.homedir()));
      cfgDirs.add(base);
      cfgDirs.add(path.join(base, '.config', tool));
      if (m[1] === 'XDG_CONFIG_HOME') cfgDirs.add(path.join(base, tool));
    }
  }
  // every directory is read (a swap is recorded, not thrown: the fingerprint must hold every settings file)
  const bases = [...new Set([...where, ...extra, ...ms.map((m) => m.dir)])];
  for (const d of cfgDirs) for (const s of settingsSwaps(d, tool, bases)) swap(`${s.why} replaces the program ${tool} runs scripts under`, s.files, s.unresolved);
  for (const s of run.settings) {
    if (s.value === undefined) {
      swap(s.why, [], `${s.why}: its value is not on the line`);
      continue;
    }
    for (const x of npmrcSwaps(`${s.key}=${s.value}`, `${tool} --${s.key}:`, bases, 0)) swap(s.why, x.files, x.unresolved);
  }
  const out = namedScripts(ms, run.names, where[0]!);
  for (const line of new Set(run.lines)) out.push(...execIn(line, ms, [...where, ...extra], `${tool} runs`));
  return out;
}
