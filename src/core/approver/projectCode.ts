/**
 * v1.8 "ask once, then remember" (the user's decision after review round 4, T335/T410/T493): in auto mode a command
 * that runs PROJECT-DEFINED code (package-manager scripts and lifecycle hooks, make recipes, just/task recipes, and the
 * runners that run them) goes to the human the first time, whatever its scripts look like. Four review rounds showed
 * that predicting every script a tool can run is not closable (make `load`, remade makefiles, just/task includes, pnpm's
 * other manifest names, `.npmrc editor=`, `yarnpkg`, environment a makefile exports …), so the decision no longer rests
 * on that prediction:
 *
 * 1. `projectCodeRun` classifies the COMMAND LINE alone (after the shell analysis: wrappers such as env, timeout, xargs,
 *    `sh -c`, `$(…)`, find -exec, git's nested commands and the package managers' exec forms are seen through). A
 *    runner program counts unless the invocation is on a short allow-list of forms documented never to run project
 *    code; anything this code cannot tell counts (fail closed).
 * 2. `buildConfigFingerprint` hashes every build-configuration file of the workspace (by name, see BUILD_CONFIG), the
 *    files the existing script analysis reads for this command (included makefiles, workspace members outside the
 *    walk …) and the files those name that the analysis does not follow (just imports, Taskfile includes, make `load`).
 *    Past a bound there is no fingerprint (and so no remembering), never a partial one.
 * 3. `projectCodeInfo` runs the existing union analysis (scriptBodies.ts) as INFORMATION for the prompt: the scripts and
 *    recipes found, with any floor hit inside them. It never decides.
 *
 * The approvals themselves live in the user's state (autoApprovals.ts); automode.ts puts the pieces together.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeCommand, progName, type SimpleCommand } from './normalize.js';
import { gitProgramOptions } from './gitConfigKeys.js';
import { scriptBodies, withInventoryScope, withReadLog } from './scriptBodies.js';
import { physicalPath } from '../util/physicalPath.js';

// ------------------------------------------------------------ classification

/** Programs that run project-defined code (scripts, recipes, tasks), by canonical (lower-cased base) name. */
export const PROJECT_CODE_RUNNERS: ReadonlySet<string> = new Set([
  // package managers (and their other names) and their package runners
  'npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'corepack',
  // antfu's ni family (`nr dev` runs a script, `ni` installs: lifecycle scripts)
  'ni', 'nr', 'nlx', 'nu', 'nun', 'nci', 'na',
  // monorepo and script runners that run package.json scripts
  'turbo', 'lerna', 'nx', 'npm-run-all', 'npm-run-all2', 'run-s', 'run-p', 'concurrently', 'rush', 'rushx', 'wsrun', 'ultra',
  // make and the task runners
  'make', 'gmake', 'bmake', 'pmake', 'just', 'task', 'go-task',
]);

/** Exec forms the shell analysis unwraps (`npx X`, `pnpm exec X`, `yarn dlx X`): their program words stay in `head`. */
const PM_HEADS: ReadonlySet<string> = new Set(['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'yarnpkg', 'bun', 'bunx', 'corepack', 'nlx']);

/**
 * Programs documented never to run one of their arguments as a command: an argument naming a runner (`grep npm`,
 * `git log --grep make`, `echo npm test`) is data for them. Any program NOT listed here that is given a runner's name or
 * a command-shaped word as an argument (`cross-env A=1 npm test`, `nodemon --exec "npm test"`, `dotenv -- make`) is
 * taken to run it (fail closed).
 */
const NON_EXEC: ReadonlySet<string> = new Set([
  'echo', 'printf', 'cat', 'tac', 'head', 'tail', 'less', 'more', 'most', 'bat', 'batcat', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'ls', 'tree', 'du', 'df',
  'wc', 'sort', 'uniq', 'cut', 'tr', 'paste', 'column', 'fold', 'fmt', 'nl', 'diff', 'cmp', 'comm', 'file', 'stat', 'basename', 'dirname', 'realpath', 'readlink',
  'pwd', 'cd', 'pushd', 'popd', 'mkdir', 'rmdir', 'rm', 'cp', 'mv', 'ln', 'touch', 'chmod', 'chown', 'tee', 'jq', 'yq', 'which', 'whereis', 'type', 'man',
  'info', 'apropos', 'whatis', 'test', '[', 'true', 'false', 'date', 'sleep', 'id', 'whoami', 'uname', 'hostname', 'export', 'unset', 'tar', 'zip', 'unzip',
  'gzip', 'gunzip', 'xz', 'unxz', 'bzip2', 'sha256sum', 'sha1sum', 'md5sum', 'shasum', 'cksum', 'curl', 'wget', 'ps', 'kill', 'git', 'sed', 'gsed', 'awk',
  'gawk', 'mawk', 'nawk', 'od', 'xxd', 'hexdump', 'strings', 'base64', 'seq', 'yes', 'expr', 'let', 'read', 'wait', 'jobs', 'exit', 'return', 'shift',
]);

/** npm commands that never run a package.json script or project code (npm 7+ command reference; `audit fix` installs). */
const NPM_NO_PROJECT_CODE: ReadonlySet<string> = new Set(['view', 'info', 'show', 'v', 'ls', 'list', 'outdated', 'audit', 'why', 'explain']);

/**
 * The allow-list: invocations of a runner documented never to run project code. Deliberately short; every entry was
 * checked against the tool's documentation, and a form is listed only when it holds for every program of that name:
 *  - npm: `--version`/`-v`, and view/info/show/v, ls/list, outdated, audit (not `fix`), why/explain as the first word
 *    (npm 7 and later: no npm config key runs code when npm loads; npm 6's onload-script did, and npm 6 is end of life);
 *  - bun: `--version`;
 *  - just: `--version`/`-V`/`--help`/`-h` (answered by its argument parser before any justfile is read);
 *  - task / go-task: `--version`.
 * Not listed on purpose: yarn in any form (a .yarnrc(.yml) yarnPath / plugins entry runs project code on EVERY yarn
 * command, `--version` included), pnpm (it may switch to the version package.json names), make in any form (`make` may be
 * BSD make, whose `-v VAR` evaluates the makefile), `just --list` and `task --list` (they evaluate the recipe files).
 */
function allowListed(prog: string, raw: string[]): boolean {
  const rest = raw.slice(1);
  const only = (...forms: string[]) => rest.length === 1 && forms.includes(rest[0]!);
  switch (prog) {
    case 'npm':
      if (only('--version', '-v')) return true;
      return NPM_NO_PROJECT_CODE.has(rest[0] ?? '') && !(rest[0] === 'audit' && rest.some((w) => /^(?:--)?fix$/.test(w)));
    case 'bun':
      return only('--version');
    case 'just':
      return only('--version', '-V', '--help', '-h');
    case 'task':
    case 'go-task':
      return only('--version');
    default:
      return false;
  }
}

export interface ProjectCodeRun {
  /** The command (or part of it) that runs project code, as shown to the human (`npm test`, `make -C web`). */
  shown: string;
  /** Why it counts (`npm runs scripts defined in package.json`). */
  why: string;
}

const NESTING_CAP = 6;

const WHY: Record<string, string> = {
  make: 'make runs recipes from the project\'s makefiles',
  just: 'just runs recipes from the project\'s justfile',
  task: 'task runs tasks from the project\'s Taskfile',
};
function runnerWhy(prog: string): string {
  if (/^(?:g|b|p)?make$/.test(prog)) return WHY.make!;
  if (prog === 'just') return WHY.just!;
  if (prog === 'task' || prog === 'go-task') return WHY.task!;
  if (/^(?:npx|pnpx|bunx|nlx)$/.test(prog)) return `${prog} runs a package binary under the project's package-manager configuration`;
  if (prog === 'corepack') return 'corepack runs the package manager the project names, which runs the project\'s scripts';
  return `${prog} runs scripts defined by the project (package.json scripts and lifecycle hooks)`;
}

const show = (words: string[]) => {
  const s = words.join(' ');
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
};

/** A node script that IS a package manager or runner (`node …/npm/bin/npm-cli.js run build`, `node .yarn/releases/yarn-4.cjs`). */
function runnerScript(w: string): boolean {
  if (!/[/\\]|\.[cm]?js$/.test(w)) return false;
  const p = w.replace(/\\/g, '/');
  if (/(?:^|\/)\.yarn\/releases\//.test(p)) return true;
  if (/(?:^|\/)node_modules\/(?:npm|pnpm|yarn|corepack|turbo|lerna|nx|npm-run-all2?|concurrently|@yarnpkg\/cli-dist|bun)\//.test(p)) return true;
  const base = path.posix.basename(p).toLowerCase().replace(/\.[cm]?js$/, '');
  return /^(?:npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|turbo|lerna|nx|npm-run-all2?|run-[sp]|concurrently|rush|rushx)(?:-cli)?(?:[-.@][\w.-]*)?$/.test(base);
}

function classifyOne(c: SimpleCommand, depth: number): ProjectCodeRun | null {
  const raw = c.rawArgv?.length ? c.rawArgv : c.argv;
  const prog = c.argv[0] ?? '';
  const head = c.head ?? [];
  // an exec form the shell analysis unwrapped (`npx tsc`, `pnpm -r exec make`, `yarn dlx x`): the package manager runs it
  const pm = head.findIndex((w) => PM_HEADS.has(progName(w)));
  if (pm >= 0) return { shown: show([...head.slice(pm), ...raw]), why: runnerWhy(progName(head[pm]!)) };
  if (!prog) return null;
  if (PROJECT_CODE_RUNNERS.has(prog)) return allowListed(prog, [prog, ...raw.slice(1)]) ? null : { shown: show(raw), why: runnerWhy(prog) };
  if (prog === 'deno' && raw.slice(1).find((w) => !w.startsWith('-')) === 'task') return { shown: show(raw), why: 'deno task runs tasks defined in the project\'s deno.json' };
  if (prog === 'node' || prog === 'nodejs') {
    if (raw.some((a) => a === '--run' || a.startsWith('--run='))) return { shown: show(raw), why: 'node --run runs a script defined in package.json' };
    const script = raw.slice(1).find(runnerScript);
    if (script) return { shown: show(raw), why: `${script} is a package manager or script runner, which runs the project's scripts` };
    return null;
  }
  if (prog === 'git') {
    // code git runs for the user: rebase -x/--exec, bisect run, submodule foreach, difftool -x … (gitConfigKeys.ts)
    for (const inner of gitProgramOptions(raw).nested) {
      const h = classify(inner, depth + 1, true);
      if (h) return { shown: h.shown, why: `git runs \`${inner.length > 60 ? inner.slice(0, 60) + '…' : inner}\`: ${h.why}` };
    }
    return null;
  }
  if (NON_EXEC.has(prog)) return null;
  // shells, eval, watch and the find family: the code they run was extracted by the shell analysis (classified as nested code)
  if (c.inner?.length && /^(?:find|gfind|bfs|fd|fdfind|sh|bash|zsh|dash|ksh|mksh|ash|fish|eval|watch)$/.test(prog)) return null;
  // a program this check does not know: an argument naming a runner, or holding a command line, may be run by it
  for (const a of raw.slice(1)) {
    const name = progName(a.replace(/^[A-Za-z_][\w]*=/, ''));
    if (PROJECT_CODE_RUNNERS.has(name) || (name === 'node' && raw.includes('--run'))) return { shown: show(raw), why: `${prog} is given \`${a}\` and may run it (${runnerWhy(name)})` };
    if (/\s/.test(a)) {
      const h = classify(a, depth + 1, true);
      if (h) return { shown: show(raw), why: `${prog} is given the command \`${a.length > 60 ? a.slice(0, 60) + '…' : a}\` and may run it (${h.why})` };
    }
  }
  return null;
}

function classify(command: string, depth: number, speculative = false): ProjectCodeRun | null {
  if (depth > NESTING_CAP) return { shown: command.slice(0, 80), why: `commands nested more than ${NESTING_CAP} levels deep: what they run cannot be told` };
  let n: ReturnType<typeof normalizeCommand>;
  try {
    n = normalizeCommand(command);
  } catch {
    // an argument that only might be a command line (speculative) and does not parse as one is data
    return speculative ? null : { shown: command.slice(0, 80), why: 'the command cannot be parsed to tell what it runs' };
  }
  for (const c of n.commands) {
    const h = classifyOne(c, depth);
    if (h) return h;
  }
  // code the line runs besides its simple commands: `sh -c`/eval/`env -S` code, `$(…)`, find -exec, function bodies …
  const nested = new Set([...n.shell, ...n.subst, ...n.execs]);
  for (const c of n.commands) for (const x of [...(c.inner ?? []), ...(c.here ?? []), ...(c.call ? [c.call] : []), ...(c.execdir ?? [])]) nested.add(x);
  for (const inner of nested) {
    const h = classify(inner, depth + 1);
    if (h) return h;
  }
  if (n.dynamic.length && !speculative) return { shown: command.slice(0, 80), why: `a program is only known when the command runs (${n.dynamic[0]}), so it may be a script runner` };
  return null;
}

/**
 * Does this command line run project-defined code? Decided from the line alone (after the shell analysis), never by
 * predicting the scripts: a runner (PROJECT_CODE_RUNNERS, `node --run`, `deno task`, a node script that is a package
 * manager, a package manager's exec form) anywhere in it counts unless it is an allow-listed form; so does anything
 * this check cannot tell apart (an unparsable line, a computed program, a command handed to an unknown program).
 */
export function projectCodeRun(command: string): ProjectCodeRun | null {
  return classify(command, 0);
}

// ------------------------------------------------------------ the build-configuration fingerprint

/** Build-configuration file names (exact). */
const BUILD_CONFIG_NAMES: ReadonlySet<string> = new Set([
  'package.json', 'package.yaml', 'package.json5',
  'GNUmakefile', 'makefile', 'Makefile',
  'justfile', 'Justfile', 'JUSTFILE', '.justfile',
  '.npmrc', '.yarnrc', '.yarnrc.yml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs', 'bunfig.toml', '.bunfig.toml',
  'turbo.json', 'turbo.jsonc', 'nx.json', 'project.json', 'lerna.json', 'rush.json', 'deno.json', 'deno.jsonc',
]);

/**
 * Is this workspace-relative path build configuration? Exact names above, `*.mk`, `Makefile.*` / `GNUmakefile.*` /
 * `makefile.*`, `*.just`, `Taskfile*.yml|yaml` (any case), and the code a yarn project runs on every yarn command
 * (`.yarn/releases/**`, `.yarn/plugins/**`). Not included, on purpose: lockfiles (they change on every install and name
 * dependency versions, whose code is not project-defined), `.env` files (values, not code; secrets) and generated
 * files such as `.pnp.cjs`.
 */
export function isBuildConfig(rel: string): boolean {
  const p = rel.split(path.sep).join('/');
  const base = path.posix.basename(p);
  if (BUILD_CONFIG_NAMES.has(base)) return true;
  if (/\.mk$/.test(base) || /^(?:GNU)?[Mm]akefile\../.test(base) || /\.just$/i.test(base) || /^taskfile[^/]*\.ya?ml$/i.test(base)) return true;
  return /(?:^|\/)\.yarn\/(?:releases|plugins)\//.test(p);
}

/** Directories never walked: dependencies and VCS data. */
const SKIP_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', '.hg', '.svn', '.jj']);

export const FINGERPRINT_LIMITS = { entries: 200_000, depth: 64, files: 10_000, bytes: 64 * 1024 * 1024, fileBytes: 16 * 1024 * 1024 };

export interface Fingerprint {
  /** sha256 over every build-config file (relative path or absolute outside the workspace, content hash), sorted. */
  hash?: string;
  /** How many files it covers. */
  files: number;
  /** Why there is no fingerprint (a bound was reached, a file cannot be read): no remembering then. */
  incomplete?: string;
}

/** Files named by recipe files that the script analysis does not follow (just import/mod, Taskfile includes, make load). */
function namedConfig(file: string, text: string, taskfile: boolean): { files: string[]; computed?: string } {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const out: string[] = [];
  let computed: string | undefined;
  if (!taskfile && (/^(?:justfile|\.justfile)$/i.test(base) || /\.just$/i.test(base))) {
    for (const m of text.matchAll(/^\s*import\??\s+(?:'([^']*)'|"([^"]*)")/gm)) out.push(path.resolve(dir, m[1] ?? m[2]!));
    for (const m of text.matchAll(/^\s*mod\??\s+([\w-]+)(?:\s+(?:'([^']*)'|"([^"]*)"))?/gm)) {
      const p = m[2] ?? m[3];
      if (p) out.push(path.resolve(dir, p));
      else for (const c of [`${m[1]}.just`, `${m[1]}/mod.just`, `${m[1]}/justfile`, `${m[1]}/.justfile`]) out.push(path.resolve(dir, c));
    }
  } else if (taskfile) {
    // `includes:` entries: `name: ./path` or `name: { taskfile: ./path }` (a directory means its Taskfile.yml)
    let inIncludes = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^includes\s*:/.test(line)) inIncludes = true;
      else if (/^\S/.test(line)) inIncludes = false;
      else if (inIncludes) {
        const m = line.match(/^\s+(?:taskfile\s*:\s*|[\w.-]+\s*:\s*)["']?([^"'#\s{][^"'#]*?|\{\{[^"'#]*?)["']?\s*(?:#.*)?$/);
        if (!m || /^(?:dir|optional|internal|aliases|flatten|excludes|vars|checksum)$/.test(line.trim().split(':')[0]!.trim())) continue;
        if (/\{\{/.test(m[1]!)) computed ??= `${file} includes ${m[1]}, only known when task runs`;
        const p = path.resolve(dir, m[1]!);
        out.push(p);
        for (const c of ['Taskfile.yml', 'Taskfile.yaml', 'taskfile.yml', 'taskfile.yaml']) out.push(path.join(p, c));
      }
    }
  } else {
    // makefiles: `load` (GNU make runs the object's setup while reading) and the literal prerequisites of rules that
    // remake an included makefile (make rebuilds it from them, then reads it again)
    const includes = new Set<string>();
    for (const m of text.matchAll(/^[ \t]*-?load[ \t]+([^\n#]+)/gm)) for (const w of m[1]!.trim().split(/\s+/)) if (!/[$(]/.test(w)) out.push(path.resolve(dir, w.replace(/\(.*$/, '')));
    for (const m of text.matchAll(/^[ \t]*(?:-|s)?include[ \t]+([^\n#]+)/gm)) for (const w of m[1]!.trim().split(/\s+/)) includes.add(w);
    for (const m of text.matchAll(/^([^\t#:=\n][^:=#\n]*?)[ \t]*::?(?!=)[ \t]*([^;=#\n]*)/gm)) {
      const targets = m[1]!.trim().split(/\s+/);
      if (!targets.some((t) => includes.has(t) || /\.mk$/.test(t) || /^(?:GNU)?[Mm]akefile/.test(t))) continue;
      for (const d of m[2]!.trim().split(/\s+/).filter(Boolean)) if (!/[$%|]/.test(d)) out.push(path.resolve(dir, d));
    }
  }
  return { files: out, computed };
}

/** sha256 of a file's bytes, or a marker for a file that does not exist; throws past the size bound. */
function fileDigest(p: string, budget: { bytes: number }): string {
  let st: fs.Stats;
  try {
    st = fs.statSync(p);
  } catch {
    return 'absent';
  }
  if (st.isDirectory()) return 'dir';
  if (!st.isFile()) return `special:${st.mode}`;
  if (st.size > FINGERPRINT_LIMITS.fileBytes) throw new Error(`${p} is larger than ${FINGERPRINT_LIMITS.fileBytes} bytes`);
  budget.bytes += st.size;
  if (budget.bytes > FINGERPRINT_LIMITS.bytes) throw new Error(`the build files hold more than ${FINGERPRINT_LIMITS.bytes} bytes`);
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/**
 * The fingerprint of the workspace's build configuration for one command: a bounded walk of the workspace (skipping
 * only node_modules and VCS data; nested repositories, caches and virtualenvs are walked: a package manager can reach
 * them) for every build-config file, plus `extra` (the files the script analysis read for this command, which may be
 * outside the workspace or carry another name), plus the files those name that the analysis does not follow. Symbolic
 * links count by target (a linked directory: its target and the build files directly in it). Every file is hashed in
 * full on every call (no cache: an mtime can be put back). Reaching a bound gives no fingerprint.
 */
export function buildConfigFingerprint(workspace: string, extra: string[] = []): Fingerprint {
  const root = physicalPath(workspace);
  const entries = new Map<string, string>();
  const budget = { bytes: 0 };
  let seen = 0;
  const key = (abs: string) => {
    const rel = path.relative(root, abs);
    return !rel || rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel.split(path.sep).join('/');
  };
  /** Files whose text may name more build files: makefiles, justfiles, Taskfiles (and YAML files a Taskfile includes). */
  const todo: { abs: string; taskfile: boolean }[] = [];
  try {
    const add = (abs: string, taskfile = false) => {
      const k = key(abs);
      if (entries.has(k)) return;
      if (entries.size >= FINGERPRINT_LIMITS.files) throw new Error(`the workspace has more than ${FINGERPRINT_LIMITS.files} build files`);
      entries.set(k, fileDigest(abs, budget));
      todo.push({ abs, taskfile });
    };
    const walk = (dir: string, depth: number) => {
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        if (dir === root) throw new Error(`the workspace cannot be listed (${(e as Error).message})`);
        entries.set(`${key(dir)}/`, 'unreadable');
        return;
      }
      for (const e of ents) {
        if (++seen > FINGERPRINT_LIMITS.entries) throw new Error(`the workspace has more than ${FINGERPRINT_LIMITS.entries} entries`);
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIRS.has(e.name)) continue;
          if (depth + 1 > FINGERPRINT_LIMITS.depth) throw new Error(`directories are nested deeper than ${FINGERPRINT_LIMITS.depth} levels`);
          walk(p, depth + 1);
        } else if (e.isSymbolicLink()) {
          let target = '';
          try {
            target = fs.readlinkSync(p);
          } catch {
            /* gone */
          }
          let st: fs.Stats | undefined;
          try {
            st = fs.statSync(p);
          } catch {
            st = undefined;
          }
          if (st?.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            entries.set(`${key(p)}@`, `link:${target}`);
            let inner: string[] = [];
            try {
              inner = fs.readdirSync(p);
            } catch {
              /* unreadable */
            }
            for (const n of inner) if (isBuildConfig(n)) add(path.join(p, n));
          } else if (isBuildConfig(key(p)) || isBuildConfig(e.name)) {
            entries.set(`${key(p)}@`, `link:${target}`);
            add(p);
          }
        } else if (e.isFile() && isBuildConfig(key(p))) add(p);
      }
    };
    walk(root, 0);
    for (const f of extra) add(path.resolve(f));
    // the files build files name that the analysis does not follow (transitively, bounded by the file count)
    while (todo.length) {
      const { abs: f, taskfile } = todo.pop()!;
      const d = entries.get(key(f));
      if (d === 'absent' || d === 'dir' || d?.startsWith('special:')) continue;
      const base = path.basename(f);
      const isTask = taskfile || /^taskfile[^/]*\.ya?ml$/i.test(base);
      if (!isTask && !/^(?:justfile|\.justfile)$/i.test(base) && !/\.just$/i.test(base) && !/\.mk$/.test(base) && !/^(?:GNU)?[Mm]akefile/.test(base)) continue;
      let text: string;
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      const named = namedConfig(f, text, isTask);
      if (named.computed) throw new Error(named.computed);
      for (const n of named.files) add(n, isTask && /\.ya?ml$/i.test(n));
    }
  } catch (e) {
    return { files: entries.size, incomplete: (e as Error).message };
  }
  const h = crypto.createHash('sha256');
  for (const k of [...entries.keys()].sort()) h.update(`${k}\0${entries.get(k)}\n`);
  return { hash: h.digest('hex'), files: entries.size };
}

// ------------------------------------------------------------ what the command will run (information only)

export interface ProjectCodeBody {
  where: string;
  body: string;
  /** A floor hit inside this body (the rest of the floor applied to it), shown highlighted. */
  floor?: string;
}

export interface ProjectCodeAnalysis {
  /** The scripts / recipes the union analysis found (at most MAX_JUDGED kept). */
  bodies: { where: string; body: string; cwd: string }[];
  total: number;
  /** Why the analysis could not tell everything the command runs, when it could not. */
  unknown?: string;
  /** Every file the analysis read or tried to read (input to the fingerprint). */
  files: string[];
}

export const MAX_SHOWN = 12;
const MAX_JUDGED = 64;

/** How deep, and how many, nested runner commands (a script that runs `make check`) the analysis follows for the fingerprint. */
const FOLLOW_DEPTH = 4;
const FOLLOW_MAX = 64;

/**
 * The union analysis (scriptBodies.ts) of a command, with the files it read. A script or recipe that itself runs
 * project code (`"check": "make check"`) is analysed too (bounded), so the files IT reads (the makefile's includes) are
 * in the fingerprint; past the bound the analysis reports `unknown` (no remembering). INFORMATION: it never decides.
 */
export function analyseProjectCode(command: string, cwd: string, workspace: string): ProjectCodeAnalysis {
  return withInventoryScope(() => {
    const files = new Set<string>();
    let first: ReturnType<typeof scriptBodies> | undefined;
    let unknown: string | undefined;
    const seen = new Set<string>();
    const todo: { command: string; cwd: string; depth: number }[] = [{ command, cwd, depth: 0 }];
    try {
      while (todo.length) {
        const t = todo.shift()!;
        // (by command text: the union is the whole workspace's, wherever it runs; the first directory's reads stand for it)
        const k = t.depth === 0 ? `\0${t.command}` : t.command;
        if (seen.has(k)) continue;
        seen.add(k);
        if (seen.size > FOLLOW_MAX) {
          unknown ??= `the scripts run more than ${FOLLOW_MAX} other script runners to follow`;
          break;
        }
        const r = withReadLog(() => scriptBodies(t.command, t.cwd, workspace));
        for (const f of r.files) files.add(f);
        first ??= r.value;
        if (r.value.unknown) unknown ??= r.value.unknown;
        for (const b of r.value.bodies) {
          if (!projectCodeRun(b.body)) continue;
          if (t.depth + 1 > FOLLOW_DEPTH) {
            unknown ??= `scripts run script runners nested more than ${FOLLOW_DEPTH} levels deep`;
            continue;
          }
          todo.push({ command: b.body, cwd: b.cwd, depth: t.depth + 1 });
        }
      }
    } catch (e) {
      unknown ??= `the analysis failed (${(e as Error).message})`;
    }
    const bodies = first?.bodies ?? [];
    return { bodies: bodies.slice(0, MAX_JUDGED), total: bodies.length, ...(unknown ? { unknown } : {}), files: [...files] };
  });
}

/**
 * What the prompt shows: the scripts and recipes found, each with the rest of the floor applied to it (`judge`:
 * prefilter without the script union), hits first, at most MAX_SHOWN. Information only.
 */
export function describeRuns(a: ProjectCodeAnalysis, judge: (body: string, cwd: string) => string | null): { runs: ProjectCodeBody[]; more: number } {
  const judged: ProjectCodeBody[] = a.bodies.map((b) => {
    let floor: string | null = null;
    try {
      floor = judge(b.body, b.cwd);
    } catch {
      floor = 'cannot be checked';
    }
    return { where: b.where, body: b.body.length > 200 ? `${b.body.slice(0, 200)}…` : b.body, ...(floor ? { floor } : {}) };
  });
  const ordered = [...judged.filter((b) => b.floor), ...judged.filter((b) => !b.floor)];
  const runs = ordered.slice(0, MAX_SHOWN);
  return { runs, more: a.total - runs.length };
}

/**
 * Whether an `unknown` from the union analysis leaves the fingerprint incomplete. A setting that swaps the program
 * scripts run under is information (every file was read and the setting lives in a fingerprinted file); anything else
 * (a bound, a file that cannot be read or parsed, a name or directory only known at run time) may hide build files the
 * fingerprint does not cover, so the approval is not remembered.
 */
export function unknownBlocksRemembering(unknown: string | undefined): boolean {
  if (!unknown) return false;
  return !/replaces the program|runs every recipe with (?:SHELL|\.SHELLFLAGS) =|changes the program scripts run under/.test(unknown);
}
