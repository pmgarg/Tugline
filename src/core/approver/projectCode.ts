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
import { globFiles, scriptBodies, withInventoryScope, withReadLog, type Swap } from './scriptBodies.js';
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
  // T335 final review, other ecosystems (each checked against the tool's documentation: a command of it can run a
  // script or task the project defines): composer (composer.json "scripts"; install/update/require/dump-autoload … run
  // its event scripts), pdm (pyproject [tool.pdm.scripts] and pre_/post_ hooks of install, lock, build …), pipenv
  // (Pipfile [scripts]), hatch (environment scripts and pre-/post-install commands in pyproject.toml / hatch.toml),
  // poetry (`poetry run` runs the project's [tool.poetry.scripts] entry points; install builds the project), mise
  // (tasks in mise.toml and task directories; env `_.source` scripts and hooks), rake (Rakefile tasks, Ruby code),
  // tox (tox.ini / tox.toml / pyproject commands), nox (noxfile.py sessions), gulp and grunt (gulpfile / Gruntfile)
  'composer', 'pdm', 'pipenv', 'hatch', 'poetry', 'mise', 'rake', 'tox', 'nox', 'gulp', 'grunt',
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

/**
 * T335 final review (audit of NON_EXEC): options and environment through which a program of that list DOES run a
 * command (`rg --pre CMD`, `sort --compress-program=CMD`, `man -P CMD`, `bat --pager CMD`, `ack --pager=CMD`, `tar -I
 * CMD`, `zip -TT CMD`, `wget --use-askpass=CMD` …), or reads a configuration file or option string that can name one
 * (`RIPGREP_CONFIG_PATH`, `man -C F`, `TAR_OPTIONS`, `LESS` …: `config`). Checked against each program's manual. A
 * long option also matches by a unique prefix (GNU getopt_long accepts `--compress-prog`); a value is taken attached
 * (`--pre=X`, `-PX`) or as the next word. `tar --checkpoint-action=exec=CMD` runs CMD.
 */
const NON_EXEC_COMMANDS: Record<string, { long?: string[]; short?: string[]; env?: string[]; config?: string[]; configEnv?: string[] }> = {
  rg: { long: ['--pre', '--hostname-bin'], configEnv: ['RIPGREP_CONFIG_PATH'] },
  sort: { long: ['--compress-program'] },
  man: { long: ['--pager', '--html'], short: ['-P', '-H'], env: ['MANPAGER', 'PAGER', 'BROWSER', 'MANROFFOPT'], config: ['-C', '--config-file'], configEnv: ['MANOPT'] },
  bat: { long: ['--pager'], env: ['BAT_PAGER', 'PAGER'], configEnv: ['BAT_CONFIG_PATH', 'BAT_OPTS'] },
  ack: { long: ['--pager'], env: ['ACK_PAGER', 'ACK_PAGER_COLOR', 'PAGER'], config: ['--ackrc'], configEnv: ['ACKRC', 'ACK_OPTIONS'] },
  ag: { long: ['--pager'], env: ['PAGER'] },
  less: { env: ['LESSOPEN', 'LESSCLOSE', 'VISUAL', 'EDITOR'], configEnv: ['LESS', 'LESSKEY', 'LESSKEYIN', 'LESSKEY_CONTENT'] },
  more: { env: ['VISUAL', 'EDITOR'], configEnv: ['MORE'] },
  most: { env: ['MOST_EDITOR', 'EDITOR'], configEnv: ['MOST_INITFILE'] },
  tar: { long: ['--use-compress-program', '--to-command', '--info-script', '--new-volume-script', '--rsh-command', '--rmt-command', '--checkpoint-action'], short: ['-I', '-F'], configEnv: ['TAR_OPTIONS'] },
  zip: { long: ['--unzip-command'], short: ['-TT'], configEnv: ['ZIPOPT'] },
  wget: { long: ['--use-askpass'], config: ['--config', '-e', '--execute'], configEnv: ['WGETRC'] },
};
NON_EXEC_COMMANDS.batcat = NON_EXEC_COMMANDS.bat!;

/**
 * The commands a NON_EXEC program is told to run by its options or environment, or the option that may name one in a
 * configuration (`config`). `env`: the assignments on the command (`BAT_PAGER=make bat x`, `env PAGER=x man ls`).
 */
function nonExecCommands(prog: string, raw: string[], env: Record<string, string> = {}): { commands: string[]; config?: string } {
  const spec = NON_EXEC_COMMANDS[prog];
  if (!spec) return { commands: [] };
  const commands: string[] = [];
  for (const k of spec.env ?? []) if (env[k] !== undefined && env[k] !== '') commands.push(env[k]!);
  const cfgEnv = (spec.configEnv ?? []).find((k) => env[k] !== undefined);
  if (cfgEnv) return { commands, config: `${cfgEnv}=${env[cfgEnv]}` };
  const longs = [...(spec.long ?? []), ...(spec.config ?? []).filter((o) => o.startsWith('--'))];
  const isConfig = (o: string) => (spec.config ?? []).includes(o);
  for (let i = 1; i < raw.length; i++) {
    const a = raw[i]!;
    if (a === '--') break;
    let opt: string | undefined;
    let value: string | undefined;
    if (a.startsWith('--')) {
      const name = a.split('=')[0]!;
      // exact, or a unique-prefix abbreviation of at least two letters
      opt = longs.find((o) => o === name) ?? (name.length >= 4 ? longs.find((o) => o.startsWith(name)) : undefined);
      if (opt) value = a.includes('=') ? a.slice(a.indexOf('=') + 1) : raw[++i];
    } else if (a.startsWith('-') && a.length > 1) {
      for (const o of [...(spec.short ?? []), ...(spec.config ?? []).filter((x) => !x.startsWith('--'))].sort((x, y) => y.length - x.length)) {
        if (a === o) {
          opt = o;
          value = raw[++i];
          break;
        }
        // attached (`-Pmake`), or the last letter of a cluster (`-czI make`: tar)
        if (o.length === 2 && a.startsWith(o) && a.length > 2) {
          opt = o;
          value = a.slice(2);
          break;
        }
        if (o.length === 2 && /^-[A-Za-z]+$/.test(a) && a.length > 2 && a.endsWith(o[1]!) && prog === 'tar') {
          opt = o;
          value = raw[++i];
          break;
        }
      }
    }
    if (!opt || value === undefined) continue;
    if (isConfig(opt)) return { commands, config: `${opt} ${value}` };
    commands.push(opt === '--checkpoint-action' ? (value.match(/^exec=([\s\S]*)$/)?.[1] ?? '') : value);
  }
  return { commands: commands.filter((c) => c.trim()) };
}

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
  composer: 'composer runs scripts defined in the project\'s composer.json (also on install and update)',
  pdm: 'pdm runs scripts and hooks defined in the project\'s pyproject.toml',
  pipenv: 'pipenv runs scripts defined in the project\'s Pipfile',
  hatch: 'hatch runs scripts and install commands defined in the project\'s pyproject.toml / hatch.toml',
  poetry: 'poetry runs the project\'s scripts and builds the project from pyproject.toml',
  mise: 'mise runs tasks, hooks and environment scripts defined in the project\'s mise configuration',
  rake: 'rake runs tasks from the project\'s Rakefile',
  tox: 'tox runs commands defined in the project\'s tox configuration',
  nox: 'nox runs sessions defined in the project\'s noxfile.py',
  gulp: 'gulp runs tasks from the project\'s gulpfile',
  grunt: 'grunt runs tasks from the project\'s Gruntfile',
};
function runnerWhy(prog: string): string {
  if (/^(?:g|b|p)?make$/.test(prog)) return WHY.make!;
  if (prog === 'just') return WHY.just!;
  if (prog === 'task' || prog === 'go-task') return WHY.task!;
  if (WHY[prog]) return WHY[prog]!;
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

// ------------------------------------------------------------ interpreters (T335 final review)

type Family = 'node' | 'deno' | 'python' | 'ruby' | 'php';
function interpreterFamily(prog: string): Family | null {
  if (/^(?:node|nodejs|tsx|ts-node(?:-esm|-script|-cwd|-transpile-only)?)$/.test(prog)) return 'node';
  if (prog === 'deno') return 'deno';
  if (/^(?:python\d*(?:\.\d+)?|pypy\d*(?:\.\d+)?)$/.test(prog)) return 'python';
  if (prog === 'ruby') return 'ruby';
  if (prog === 'php') return 'php';
  return null;
}

/**
 * Each interpreter's option grammar, as far as it decides which word is the script: long options that take the next
 * word, short letters that take a value (attached or the next word), inline code (`-e`, `-c`: the shell analysis
 * judges the code), the module (`python -m`) and script (`php -f`, `ruby -S`) options, known flags, and words that are
 * subcommands (`tsx watch`, `node inspect`, `deno run`). An option it does not know may take the next word: then that
 * word AND the one after it are taken as the possible script.
 */
const GRAMMAR: Record<Family, { long: RegExp; flag: RegExp; inline: RegExp; shortValue: string; shortFlags: string; shortInline: string; shortModule?: string; shortScript?: string; subcommands?: Set<string> }> = {
  node: {
    long: /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--env-file|--env-file-if-exists|--title|--test-reporter|--test-reporter-destination|--test-name-pattern|--test-skip-pattern|--watch-path|--redirect-warnings|--snapshot-blob|--disable-warning|--report-dir|--report-directory|--report-filename|--diagnostic-dir|--cpu-prof-dir|--heap-prof-dir|--icu-data-dir|--openssl-config|-P|--project|-O|--compiler-options|--compiler|-I|--ignore|--tsconfig|--scope-dir|--cwd|--dir|-D|--ignore-diagnostics)$/,
    flag: /^(?:-[ichvTH]|--(?:inspect(?:-brk|-wait)?|watch|test|check|interactive|version|help|no-[\w-]+|trace-[\w-]+|experimental-(?!loader$)[\w-]+|enable-[\w-]+|expose-gc|preserve-symlinks(?:-main)?|abort-on-uncaught-exception|pending-deprecation|throw-deprecation|no-deprecation|frozen-intrinsics|zero-fill-buffers|verbose|transpile-only|swc|esm|files|pretty|cwd-mode|script-mode|type-check|skip-project|skip-ignore|log-error|prefer-ts-exts|emit|clear-screen|no-cache|preserve-watch-output|enable-source-maps))$/,
    inline: /^(?:-e|--eval|-p|--print|-pe|-ep)$/,
    shortValue: '',
    shortFlags: '',
    shortInline: '',
    subcommands: new Set(['watch', 'inspect']),
  },
  deno: {
    long: /^(?:-c|--config|--import-map|--lock|--cert|--location|--seed|--v8-flags|--ext|--env-file|--node-modules-dir|--vendor)$/,
    flag: /^(?:-A|-q|-r|-L|--allow-[\w-]+|--deny-[\w-]+|--no-[\w-]+|--quiet|--reload|--watch|--unstable[\w-]*|--check|--cached-only|--frozen|--inspect(?:-brk|-wait)?)$/,
    inline: /^(?:-e|--eval)$/,
    shortValue: '',
    shortFlags: '',
    shortInline: '',
    subcommands: new Set(['run', 'serve', 'test', 'bench', 'compile', 'check', 'install', 'x']),
  },
  python: { long: /^--check-hash-based-pycs$/, flag: /^--(?:help|version|help-[\w-]+)$/, inline: /^$/, shortValue: 'WX', shortFlags: 'bBdEhiIOPqRsSuvVx', shortInline: 'c', shortModule: 'm' },
  ruby: { long: /^$/, flag: /^--(?:verbose|version|help|copyright|jit|yjit|rjit|backtrace-limit|disable-[\w-]+|enable-[\w-]+)$/, inline: /^$/, shortValue: 'ICEFKTx0Wr', shortFlags: 'acdhlnpsvwyU', shortInline: 'e', shortScript: 'S' },
  php: { long: /^$/, flag: /^--(?:version|help|info|ini|modules)$/, inline: /^$/, shortValue: 'cdztS', shortFlags: 'aCehHilmnqsvw', shortInline: 'rBRFE', shortScript: 'f' },
};

const computedWord = (w: string) => /[$`]/.test(w);

/** The words that may be the script an interpreter runs (or its module), or the computed word that decides it. */
function interpreterScript(f: Family, raw: string[]): { computed?: string; candidates: string[]; code?: string; libs: string[] } {
  const g = GRAMMAR[f];
  const args = raw.slice(1);
  const cands: string[] = [];
  /** T335 final review: libraries loaded before the program (`ruby -rrake`, `node -r X`/`--import X`, `php -d auto_prepend_file=X`) */
  const libs: string[] = [];
  let ambiguous = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (computedWord(a)) return { computed: a, candidates: cands, libs };
    if (a === '--') {
      const n = args[i + 1];
      if (n !== undefined && computedWord(n)) return { computed: n, candidates: cands, libs };
      if (n !== undefined) cands.push(n);
      break;
    }
    if (a.startsWith('-') && a.length > 1) {
      const name = a.split('=')[0]!;
      // inline code: the shell analysis judges it (code that starts processes asks); computed code is a computed program
      if (g.inline.test(name)) {
        const code = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args[i + 1];
        return code !== undefined && computedWord(code) ? { computed: code, candidates: cands, libs } : { candidates: cands, code, libs };
      }
      if (a.startsWith('--') || !g.shortValue && !g.shortFlags && !g.shortInline) {
        const lib = f === 'node' && /^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(name);
        if (a.includes('=')) {
          if (lib) libs.push(a.slice(a.indexOf('=') + 1));
          continue;
        }
        if (g.long.test(name)) {
          const v = args[++i];
          if (v !== undefined && computedWord(v)) return { computed: v, candidates: cands, libs };
          if (v !== undefined && lib) libs.push(v);
        } else if (!g.flag.test(name)) ambiguous = true;
        continue;
      }
      // a cluster of short options (`-uB`, `-mpdm`, `-rjson`, `-Wignore`)
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]!;
        const rest = () => (k + 1 < a.length ? a.slice(k + 1) : args[++i]);
        if (g.shortInline.includes(ch)) {
          const code = rest();
          return code !== undefined && computedWord(code) ? { computed: code, candidates: cands, libs } : { candidates: cands, code, libs };
        }
        if (g.shortModule?.includes(ch) || g.shortScript?.includes(ch)) {
          const v = rest();
          if (v === undefined) return { candidates: cands, libs };
          if (computedWord(v)) return { computed: v, candidates: cands, libs };
          return { candidates: [...cands, v], libs };
        }
        if (g.shortValue.includes(ch)) {
          const v = rest();
          if (v !== undefined && computedWord(v)) return { computed: v, candidates: cands, libs };
          if (v !== undefined && ((f === 'ruby' && ch === 'r') || (f === 'php' && ch === 'd' && /^auto_(?:prepend|append)_file=/.test(v)))) libs.push(v.replace(/^auto_(?:prepend|append)_file=/, ''));
          break;
        }
        if (!g.shortFlags.includes(ch)) {
          ambiguous = true;
          break;
        }
      }
      continue;
    }
    if (f === 'deno' && a === 'eval' && !cands.length) {
      const code = args.slice(i + 1).find((x) => !x.startsWith('-'));
      return code !== undefined && computedWord(code) ? { computed: code, candidates: cands, libs } : { candidates: cands, code, libs };
    }
    if (g.subcommands?.has(a) && !cands.length && !ambiguous) continue;
    cands.push(a);
    // after an option this grammar does not know, the word may have been its value: the next word may be the script
    if (ambiguous) {
      ambiguous = false;
      continue;
    }
    break;
  }
  return { candidates: cands, libs };
}

const PY_RUNNERS = new Set(['pdm', 'pipenv', 'poetry', 'hatch', 'tox', 'nox']);
/** The runner an interpreter's script or module is (`python -m pdm`, `php composer.phar`, `ruby …/rake`, `deno run npm:npm`), or null. */
function interpreterRunner(f: Family, w: string): string | null {
  const base = path.posix.basename(w.replace(/\\/g, '/')).toLowerCase();
  if (f === 'node') return runnerScript(w) ? base : null;
  if (f === 'deno') {
    const spec = w.match(/^npm:(@?[^@/\s]+(?:\/[^@/\s]+)?)/)?.[1];
    if (spec) return PROJECT_CODE_RUNNERS.has(spec.replace(/^@yarnpkg\/cli(?:-dist)?$/, 'yarn')) || spec === '@yarnpkg/cli-dist' ? spec : null;
    return runnerScript(w) ? base : null;
  }
  if (f === 'python') {
    const n = base.replace(/(?:-script)?\.(?:py|pyz|exe)$/, '').replace(/\.__main__$/, '').split('.')[0]!;
    return PY_RUNNERS.has(n) ? n : null;
  }
  if (f === 'ruby') return base.replace(/\.rb$/, '') === 'rake' ? 'rake' : null;
  return base.replace(/\.(?:phar|php)$/, '').replace(/[-_.]?\d[\w.-]*$/, '') === 'composer' ? 'composer' : null;
}

/** The runner a preloaded library is (`-rrake`, `node -r npm/lib/cli.js`, `--import @yarnpkg/cli`), or null. */
function libraryRunner(f: Family, lib: string): string | null {
  const p = lib.replace(/\\/g, '/').replace(/^node:/, '');
  const segs = p.toLowerCase().split(/[/.]+/).filter(Boolean);
  if (f === 'ruby') return segs.includes('rake') ? 'rake' : null;
  if (f === 'php') return segs.some((x) => /^composer/.test(x)) ? 'composer' : null;
  if (f === 'node' || f === 'deno') {
    if (runnerScript(p)) return path.posix.basename(p);
    const pkg = p.match(/^(?:npm:)?(@[^/]+\/[^/]+|[^/]+)/)?.[1]?.toLowerCase() ?? '';
    return RUNNER_PACKAGES.test(pkg) ? pkg : null;
  }
  return segs.some((x) => PY_RUNNERS.has(x)) ? segs.find((x) => PY_RUNNERS.has(x))! : null;
}

/** Package names of the node runners (a require/import of one runs the project's scripts in-process). */
const RUNNER_PACKAGES = /^(?:npm|npx|pnpm|yarn|yarnpkg|@yarnpkg\/(?:cli|cli-dist|core)|corepack|turbo|lerna|nx|@nx\/[\w-]+|npm-run-all2?|concurrently|@microsoft\/rush|@rushstack\/[\w-]+|bun|gulp|gulp-cli|grunt|grunt-cli)$/;

/**
 * Does inline interpreter code load a script runner in-process? Any string literal or imported module naming one (a
 * path segment: `'pdm'`, `"rake"`, `'tox.__main__'`, `require('npm')`), the runner's own entry points (`Rake.`,
 * `Composer\`), or a module loaded by a computed name (`require(x)`, `runpy.run_module(m)`, `__import__(n)`,
 * `importlib.import_module(n)`, `load(x)`): what that loads is only known when the code runs. Returns why, or null.
 */
function codeLoadsRunner(f: Family, code: string): string | null {
  const names = f === 'ruby' ? new Set(['rake']) : f === 'php' ? new Set(['composer']) : f === 'python' ? PY_RUNNERS : null;
  // the module names in literals and import statements
  const literals = [...code.matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
  const imported = f === 'python' ? [...code.matchAll(/\b(?:import|from)\s+([\w.]+(?:\s*,\s*[\w.]+)*)/g)].flatMap((m) => m[1]!.split(/\s*,\s*/)) : f === 'node' || f === 'deno' ? [...code.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => m[1]!) : [];
  for (const v of [...literals, ...imported]) {
    if (f === 'node' || f === 'deno') {
      if (libraryRunner(f, v.trim())) return `loads ${v.trim()}`;
      continue;
    }
    const segs = v.toLowerCase().split(/[/.\\\s:]+/).filter(Boolean);
    const hit = segs.find((x) => names!.has(x) || (f === 'php' && /^composer/.test(x)));
    if (hit) return `names ${hit} (${v.length > 40 ? v.slice(0, 40) + '…' : v})`;
  }
  if (f === 'ruby' && /\bRake\s*(?:\.|::)/.test(code)) return 'uses Rake';
  if (f === 'php' && /\bComposer\s*\\/i.test(code)) return 'uses Composer';
  // a module loaded by a name the code computes
  const dynamic: Record<Family, RegExp> = {
    node: /\b(?:require|import)\s*\(\s*(?!["'`][^"'`$]*["'`]\s*\))/,
    deno: /\bimport\s*\(\s*(?!["'`][^"'`$]*["'`]\s*\))/,
    python: /(?:\b(?:__import__|import_module|run_module|run_path|load_module|spec_from_file_location)|(?<![.\w])(?:exec|eval|compile))\s*\(\s*(?!["'][^"']*["']\s*[,)])/,
    ruby: /(?<![.\w])(?:require|require_relative|load|eval|instance_eval|class_eval|module_eval|const_get)\b\s*\(?\s*(?!["'][^"'#]*["'])[^\s)]/,
    php: /\b(?:require|require_once|include|include_once|eval)\b\s*\(?\s*(?!["'][^"'$]*["'])[^\s)]/,
  };
  if (dynamic[f].test(code)) return 'loads a module whose name it computes';
  return null;
}

function classifyOne(c: SimpleCommand, depth: number): ProjectCodeRun | null {
  const raw = c.rawArgv?.length ? c.rawArgv : c.argv;
  const prog = c.argv[0] ?? '';
  const head = c.head ?? [];
  // an exec form the shell analysis unwrapped (`npx tsc`, `pnpm -r exec make`, `yarn dlx x`): the package manager runs it
  // (final review: also the other runners' run forms the wrapper grammar unwraps: `pdm run X`, `poetry run X`, `pipenv
  // run X`, `hatch run X`, `mise x -- X`: the runner loads the project's configuration, scripts and environment first)
  const pm = head.findIndex((w) => PM_HEADS.has(progName(w)) || PROJECT_CODE_RUNNERS.has(progName(w)));
  if (pm >= 0) return { shown: show([...head.slice(pm), ...raw]), why: runnerWhy(progName(head[pm]!)) };
  if (!prog) return null;
  if (PROJECT_CODE_RUNNERS.has(prog)) return allowListed(prog, [prog, ...raw.slice(1)]) ? null : { shown: show(raw), why: runnerWhy(prog) };
  if (prog === 'deno' && raw.slice(1).find((w) => !w.startsWith('-')) === 'task') return { shown: show(raw), why: 'deno task runs tasks defined in the project\'s deno.json' };
  const family = interpreterFamily(prog);
  if (family) {
    if (family === 'node' && raw.some((a) => a === '--run' || a.startsWith('--run='))) return { shown: show(raw), why: 'node --run runs a script defined in package.json' };
    const script = family === 'node' || family === 'deno' ? raw.slice(1).find(runnerScript) : undefined;
    if (script) return { shown: show(raw), why: `${script} is a package manager or script runner, which runs the project's scripts` };
    // T335 final review: the script (or module) an interpreter runs, when it is computed (`node "$(which npm)" test`,
    // `python -m $(…)`) or is a runner (`python -m pdm run x`, `php composer.phar test`, `ruby -S rake`, `deno run npm:npm`)
    const s = interpreterScript(family, raw);
    if (s.computed) return { shown: show(raw), why: `the program ${prog} runs (${s.computed}) is only known when the command runs, so it may be a script runner` };
    // T335 final review: a runner loaded in-process (`ruby -rrake -e 'Rake.application.run'`, `require "rake"`, python
    // `runpy.run_module('pdm')`, node `require('npm')`), by a preload option or by the inline code
    for (const lib of s.libs) {
      if (computedWord(lib)) return { shown: show(raw), why: `${prog} loads ${lib}, only known when the command runs, so it may be a script runner` };
      const r = libraryRunner(family, lib);
      if (r) return { shown: show(raw), why: `${prog} loads ${lib}: ${runnerWhy(r)}` };
    }
    if (s.code !== undefined) {
      const r = codeLoadsRunner(family, s.code);
      if (r) return { shown: show(raw), why: `the ${prog} code ${r}, so it may run the project's scripts or tasks` };
    }
    for (const c of s.candidates) {
      const r = interpreterRunner(family, c);
      if (r) return { shown: show(raw), why: `${prog} runs ${c}: ${runnerWhy(r)}` };
    }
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
  if (NON_EXEC.has(prog)) {
    // T335 final review: the options and environment through which these programs DO run a command
    const r = nonExecCommands(prog, raw, c.env);
    if (r.config) return { shown: show(raw), why: `${prog} reads ${r.config}, which can make it run any command (a pager, a preprocessor), so it may run a script runner` };
    for (const cmd of r.commands) {
      if (computedWord(cmd)) return { shown: show(raw), why: `${prog} runs the command ${cmd}, only known when it runs, so it may be a script runner` };
      const h = classify(cmd, depth + 1);
      if (h) return { shown: show(raw), why: `${prog} runs \`${cmd.length > 60 ? cmd.slice(0, 60) + '…' : cmd}\`: ${h.why}` };
    }
    return null;
  }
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

/**
 * Build-configuration file names, compared lower-cased (T493 final review: just finds `JustFile` in any case, and a
 * case-insensitive file system makes any casing of any name the same file; a superset is safe).
 */
const BUILD_CONFIG_NAMES: ReadonlySet<string> = new Set([
  'package.json', 'package.yaml', 'package.json5',
  'gnumakefile', 'makefile',
  'justfile', '.justfile',
  '.npmrc', '.yarnrc', '.yarnrc.yml', '.env.yarn', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs', 'bunfig.toml', '.bunfig.toml',
  'turbo.json', 'turbo.jsonc', 'nx.json', 'project.json', 'lerna.json', 'rush.json', 'deno.json', 'deno.jsonc',
  // T335 final review: the other ecosystems' runners
  'composer.json', 'pyproject.toml', 'pdm.toml', '.pdm.toml', '.pdm-python', 'pipfile', 'hatch.toml', 'poetry.toml', 'tox.ini', 'tox.toml', 'setup.cfg', 'noxfile.py',
  'rakefile', 'rakefile.rb', '.tool-versions',
  // T534 final review: yarn Plug'n'Play's runtime, which yarn injects into every script it runs (NODE_OPTIONS=--require
  // .pnp.cjs, --experimental-loader .pnp.loader.mjs): generated by `yarn install`, so an install asks again
  '.pnp.cjs', '.pnp.js', '.pnp.loader.mjs', '.pnp.data.json',
]);

/**
 * Is this workspace-relative path build configuration? The names above (any case), `*.mk`, `Makefile.*` /
 * `GNUmakefile.*`, `*.just`, `Taskfile*.yml|yaml`, `*.rake`, mise configuration (`mise.toml`, `.mise.toml`,
 * `mise.<env>.toml`, `mise.local.toml`, `.config/mise.toml`, `.config/mise/**`, `mise/config.toml`, `.mise/**`) and its
 * file tasks (`mise-tasks/**`, `.mise-tasks/**`, `mise/tasks/**`), `gulpfile.*` (and a `gulpfile.js/` directory),
 * `Gruntfile.*`, rush's `common/config/rush/**` and `common/config/rush-plugins/**` (command-line.json custom
 * commands …) and `rush-project.json`, and the code a yarn project runs on every yarn command (`.yarn/releases/**`,
 * `.yarn/plugins/**`). Not included, on purpose: lockfiles (they change on every install and name dependency
 * versions, whose code is not project-defined), `.env` files in general (values, not code; secrets: one a makefile
 * includes or a tool is told to load is fingerprinted as a named file). yarn PnP's generated `.pnp.cjs` / `.pnp.loader.mjs` ARE included (T534: yarn injects them into every script).
 */
export function isBuildConfig(rel: string): boolean {
  const p = rel.split(path.sep).join('/');
  const lower = p.toLowerCase();
  const base = path.posix.basename(lower);
  if (BUILD_CONFIG_NAMES.has(base)) return true;
  if (/\.mk$/.test(base) || /^(?:gnu)?makefile\../.test(base) || /\.just$/.test(base) || /^taskfile[^/]*\.ya?ml$/.test(base) || /\.rake$/.test(base)) return true;
  if (/^\.?mise(?:\.[\w-]+)*\.toml$/.test(base) || /^(?:gulpfile|gruntfile)\.[\w.]+$/.test(base) || base === 'rush-project.json') return true;
  if (/(?:^|\/)(?:\.config\/mise(?:\/|\.toml$)|\.?mise\/(?:config\.toml$|conf\.d\/|tasks\/)|\.mise\/|\.?mise-tasks\/|gulpfile\.[\w.]+\/)/.test(lower)) return true;
  if (/(?:^|\/)common\/config\/rush(?:-plugins)?\//.test(lower)) return true;
  return /(?:^|\/)\.yarn\/(?:releases|plugins)\//.test(lower);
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

/** Which kind of file `namedConfig` reads for the files it names, or null. */
type ConfigKind = 'task' | 'just' | 'make' | 'mise' | 'pyproject' | 'nx' | 'nxproject' | 'env';
function configKind(abs: string, taskfile: boolean): ConfigKind | null {
  const base = path.basename(abs).toLowerCase();
  // T534 final review: Nx (nx.json plugins, and the .env files Nx loads into every task of a project)
  if (base === 'nx.json') return 'nx';
  if (base === 'project.json') return 'nxproject';
  // T410 final review: an environment file a build file or runner loads (its code-loading variables name more files)
  if (/^\.env(?:\.[\w.-]+)?$/.test(base) || /^[^/]*\.env$/.test(base)) return 'env';
  if (taskfile || /^taskfile[^/]*\.ya?ml$/.test(base)) return 'task';
  if (/^\.?justfile$/.test(base) || /\.just$/.test(base)) return 'just';
  if (/\.mk$/.test(base) || /^(?:gnu)?makefile/.test(base)) return 'make';
  if (/^\.?mise(?:\.[\w-]+)*\.toml$/.test(base) || /(?:^|[\\/])\.?(?:config[\\/])?mise[\\/](?:config\.toml|conf\.d[\\/][^\\/]+\.toml)$/i.test(abs)) return 'mise';
  if (base === 'pyproject.toml') return 'pyproject';
  return null;
}

interface Named {
  files: string[];
  /** directories whose files (recursive: and below) are code or configuration (mise `_.path`, task `includes`) */
  dirs: { dir: string; recursive: boolean }[];
  /** glob patterns (absolute) whose matches are included (make `include $(wildcard …)`) */
  globs: string[];
  computed?: string;
}

/** The quoted strings of a TOML value on one line (`"a"`, `['a', 'b']`, `{ path = "x" }`). */
const tomlStrings = (v: string) => [...v.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'/g)].map((m) => m[1] ?? m[2] ?? '').filter(Boolean);

/**
 * Files named by build files that the script analysis does not follow (just import/mod and dotenv settings, Taskfile
 * includes and dotenv, make `load` and includes, mise env files, sources, PATH directories, task files and task
 * includes, pdm `env_file`). `root`: the workspace (a relative make include is also looked up in every directory from
 * the makefile's up to it: make resolves it where make runs).
 */
function namedConfig(file: string, text: string, kind: ConfigKind, root: string): Named {
  const dir = path.dirname(file);
  const out: string[] = [];
  const dirs: Named['dirs'] = [];
  const globs: string[] = [];
  let computed: string | undefined;
  const templated = (v: string) => /\{\{|\$[({A-Za-z_]|`/.test(v);
  /** the file's directory and each one above it up to the workspace (make and the runners resolve where they run) */
  const where: string[] = [];
  for (let x = dir; ; x = path.dirname(x)) {
    where.push(x);
    if (x === root || path.dirname(x) === x || !x.startsWith(root + path.sep)) break;
  }
  // T410 final review: code-loading and program-locating environment a build file sets or exports (every kind)
  const env = codeEnvRefs(text, where, root);
  out.push(...env.files);
  dirs.push(...env.dirs);
  if (env.computed) computed ??= `${file}: ${env.computed}`;
  if (kind === 'env') {
    /* the variables above are all an environment file can name */
  } else if (kind === 'nx') {
    // local plugins named in nx.json (`"plugins": ["./tools/plugin.js", { "plugin": "./tools/p" }]`): Nx requires them
    // on every command; a bare package name is a dependency (node_modules), not a project file
    let j: { plugins?: unknown[] } = {};
    try {
      j = JSON.parse(text) as typeof j;
    } catch {
      computed ??= `${file} cannot be parsed to find the plugins Nx loads`;
    }
    for (const pl of Array.isArray(j?.plugins) ? j.plugins : []) {
      const v = typeof pl === 'string' ? pl : typeof (pl as { plugin?: unknown })?.plugin === 'string' ? (pl as { plugin: string }).plugin : undefined;
      if (v === undefined) continue;
      if (templated(v)) computed ??= `${file} names the plugin ${v}, only known when Nx runs`;
      if (!/^(?:\.{1,2}[\\/]|[\\/])/.test(v) && !/^(?:tools|libs|packages|apps)\//.test(v)) continue;
      const abs = path.resolve(dir, v);
      for (const c of [abs, `${abs}.js`, `${abs}.ts`, `${abs}.cjs`, `${abs}.mjs`]) out.push(c);
      dirs.push({ dir: abs, recursive: true });
    }
    // the .env files Nx loads into every task (workspace and project roots: .env, .local.env, .env.local, .env.<target>,
    // .<target>.env …), listed again on every check: a new one changes the fingerprint
    globs.push(path.join(dir, '.env*'), path.join(dir, '.*.env'));
  } else if (kind === 'nxproject') {
    globs.push(path.join(dir, '.env*'), path.join(dir, '.*.env'));
  } else if (kind === 'just') {
    for (const m of text.matchAll(/^\s*import\??\s+(?:'([^']*)'|"([^"]*)")/gm)) out.push(path.resolve(dir, m[1] ?? m[2]!));
    for (const m of text.matchAll(/^\s*mod\??\s+([\w-]+)(?:\s+(?:'([^']*)'|"([^"]*)"))?/gm)) {
      const p = m[2] ?? m[3];
      if (p) out.push(path.resolve(dir, p));
      else for (const c of [`${m[1]}.just`, `${m[1]}/mod.just`, `${m[1]}/justfile`, `${m[1]}/.justfile`]) out.push(path.resolve(dir, c));
    }
    // the environment file just loads (`set dotenv-load`, `dotenv-filename` searched upwards, `dotenv-path`)
    const fname = text.match(/^\s*set\s+dotenv-filename\s*:=\s*(?:'([^']*)'|"([^"]*)")/m);
    const fpath = text.match(/^\s*set\s+dotenv-path\s*:=\s*(?:'([^']*)'|"([^"]*)")/m);
    if (fpath) out.push(path.resolve(dir, fpath[1] ?? fpath[2]!));
    // T493 final review: a recipe's `[script("./P")]` interpreter (like `set script-interpreter`)
    for (const m of text.matchAll(/^\s*\[[^\]\n]*\bscript\s*\(\s*([^)\n]*)\)/gm)) {
      const prog = tomlStrings(m[1]!)[0];
      if (prog === undefined) continue;
      if (templated(prog)) computed ??= `${file} names the script interpreter ${prog}, only known when just runs`;
      if (/[\\/]/.test(prog)) out.push(path.resolve(dir, prog));
    }
    if (fname || /^\s*set\s+dotenv-(?:load|required)\b/m.test(text)) {
      const n = fname ? (fname[1] ?? fname[2]!) : '.env';
      for (let x = dir; ; x = path.dirname(x)) {
        out.push(path.resolve(x, n));
        if (x === root || path.dirname(x) === x || !x.startsWith(root)) break;
      }
    }
  } else if (kind === 'mise') {
    // `_.file`, `_.source`, `_.path`, task `file =`, `[task_config] includes`, `_ = { source = "x" }` (any of them on a line)
    for (const line of text.split(/\r?\n/)) {
      for (const m of line.matchAll(/(?:^|[\s{,.])(file|source|path|includes)\s*=\s*((?:\[[^\]]*\]|\{[^}]*\}|"(?:[^"\\]|\\.)*"|'[^']*'))/g)) {
        // mise resolves relative paths against the config root (the project directory, also for .config/mise.toml)
        const configRoot = /[\\/](?:\.config|\.mise|mise)$/.test(dir) ? path.dirname(dir) : /[\\/]\.config[\\/]mise$/.test(dir) ? path.dirname(path.dirname(dir)) : dir;
        for (const raw of tomlStrings(m[2]!)) {
          const v = raw.replace(/\{\{\s*config_root\s*\}\}/g, configRoot).replace(/\{\{\s*env\.HOME\s*\}\}/g, process.env.HOME ?? '~');
          if (templated(v)) computed ??= `${file} names ${raw}, only known when mise runs`;
          const abs = path.resolve(dir, v.replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
          const alt = path.resolve(configRoot, v.replace(/^~(?=\/|$)/, process.env.HOME ?? '~'));
          for (const p of new Set([abs, alt])) {
            if (m[1] === 'path') dirs.push({ dir: p, recursive: false });
            else if (m[1] === 'includes') {
              out.push(p);
              dirs.push({ dir: p, recursive: true });
            } else out.push(p);
          }
        }
      }
    }
  } else if (kind === 'pyproject') {
    // pdm scripts' `env_file = ".env"` / `env_file.override = "x"` / `env_file = { override = "x" }`
    for (const m of text.matchAll(/^\s*(?:[\w.-]+\.)?env_file(?:\.(?:override))?\s*=\s*(.*)$/gm)) for (const v of tomlStrings(m[1]!)) {
      if (templated(v)) computed ??= `${file} names ${v}, only known when the script runs`;
      out.push(path.resolve(dir, v));
    }
  } else if (kind === 'task') {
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
    // `dotenv: ['.env', 'x.env']` (top level or per task; inline or as a list on the lines below): task loads them
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(/^(\s*)dotenv\s*:\s*(.*?)\s*(?:#.*)?$/);
      if (!m) continue;
      const vals = m[2] ? (tomlStrings(m[2]).length ? tomlStrings(m[2]) : m[2].replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean)) : [];
      if (!m[2]) for (let k = i + 1; k < lines.length && /^\s*-/.test(lines[k]!); k++) vals.push(lines[k]!.replace(/^\s*-\s*/, '').replace(/^["']|["']$/g, '').trim());
      for (const v of vals) {
        if (templated(v)) computed ??= `${file} loads ${v}, only known when task runs`;
        out.push(path.resolve(dir, v));
      }
    }
  } else {
    // makefiles: `load` (GNU make runs the object's setup while reading) and the literal prerequisites of rules that
    // remake an included makefile (make rebuilds it from them, then reads it again)
    const includes = new Set<string>();
    for (const m of text.matchAll(/^[ \t]*-?load[ \t]+([^\n#]+)/gm)) for (const w of m[1]!.trim().split(/\s+/)) if (!/[$(]/.test(w)) out.push(path.resolve(dir, w.replace(/\(.*$/, '')));
    for (const m of text.matchAll(/^[ \t]*(?:-|s)?include[ \t]+([^\n#]+)/gm)) for (const w of m[1]!.trim().split(/\s+/)) includes.add(w);
    // T335/T492 final review: every makefile's includes (literal names, `.env` too, and `$(wildcard …)` of literal
    // patterns), looked up in the makefile's directory and each directory above it up to the workspace (make looks
    // where it runs). A name built from variables is evaluated by the analysis for the makefiles the command reads.
    // T492 final review: makefile text that `$(eval …)` reads. `$(file <F)` anywhere reads F (as makefile text when it
    // is eval'd, or into a recipe), and an `include` written anywhere in a makefile that evals (inside `$(eval include
    // F)`, or in a variable a later `$(eval $(V))` expands) includes F: each literal F is fingerprinted where make runs;
    // a name only known at run time, and an eval of what a `$(shell …)` prints, give no remembering
    for (const m of text.matchAll(/\$[({]file[ \t]+<[ \t]*([^)}\n]*)[)}]/g)) {
      const w = m[1]!.trim();
      if (!w || /[$`]/.test(w)) computed ??= `${file} reads a file named ${w || '(nothing)'}, only known when make runs`;
      else for (const d of where) out.push(path.resolve(d, w));
    }
    for (const body of makeEvalBodies(text)) {
      if (/\$[({]shell[ \t]|`|!=/.test(body)) computed ??= `${file} evaluates \`$(eval ${body.length > 40 ? body.slice(0, 40) + '…' : body})\`, makefile text a command prints when make runs`;
      for (const m of body.matchAll(/(?:^|[\s;(])(?:-|s)?include[ \t]+([^\n#)]+)/g)) {
        for (const w of m[1]!.trim().split(/\s+/).filter(Boolean)) {
          if (/[$`]/.test(w)) computed ??= `${file} evaluates an include of ${w}, only known when make runs`;
          else for (const d of where) (/[*?[]/.test(w) ? globs : out).push(path.resolve(d, w));
        }
      }
    }
    if (/\$[({]eval[ \t]/.test(text)) {
      for (const m of text.matchAll(/(?:^|[=\s;(])(?:-|s)?include[ \t]+([^\n#)$]+)/gm)) for (const w of m[1]!.trim().split(/\s+/).filter(Boolean)) for (const d of where) (/[*?[]/.test(w) ? globs : out).push(path.resolve(d, w));
    }
    for (const m of text.matchAll(/^[ \t]*(?:-|s)?include[ \t]+([^\n#]+)/gm)) {
      const line = m[1]!.trim();
      const wild = [...line.matchAll(/\$[({]wildcard[ \t]+([^)}$]+)[)}]/g)].map((w) => w[1]!);
      const rest = line.replace(/\$[({]wildcard[ \t]+[^)}$]+[)}]/g, ' ');
      for (const w of wild.flatMap((x) => x.trim().split(/\s+/))) for (const d of where) globs.push(path.resolve(d, w));
      for (const w of rest.split(/\s+/).filter((x) => x && !/[$()]/.test(x))) for (const d of where) (/[*?[]/.test(w) ? globs : out).push(path.resolve(d, w));
    }
    for (const m of text.matchAll(/^([^\t#:=\n][^:=#\n]*?)[ \t]*::?(?!=)[ \t]*([^;=#\n]*)/gm)) {
      const targets = m[1]!.trim().split(/\s+/);
      if (!targets.some((t) => includes.has(t) || /\.mk$/.test(t) || /^(?:GNU)?[Mm]akefile/.test(t))) continue;
      for (const d of m[2]!.trim().split(/\s+/).filter(Boolean)) if (!/[$%|]/.test(d)) out.push(path.resolve(dir, d));
    }
  }
  return { files: out, dirs, globs, ...(computed ? { computed } : {}) };
}

/** The argument text of every `$(eval …)` / `${eval …}` in a makefile (balanced parentheses; linear). */
function makeEvalBodies(text: string): string[] {
  const out: string[] = [];
  const re = /\$([({])eval[ \t]/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const open = m[1]!;
    const close = open === '(' ? ')' : '}';
    let depth = 1;
    let i = m.index + m[0].length;
    const start = i;
    for (; i < text.length && depth > 0; i++) {
      const ch = text[i];
      if (ch === open) depth++;
      else if (ch === close) depth--;
    }
    out.push(text.slice(start, depth === 0 ? i - 1 : i));
    re.lastIndex = Math.max(re.lastIndex, start);
    if (out.length > 1000) break;
  }
  return out;
}

/**
 * T410 final review: environment variables that load code or locate programs, which a build file can set for every
 * command it runs (makefile `export NODE_OPTIONS := --require ./x.cjs`, `export BASH_ENV := ./x.sh`, `export PATH :=
 * $(CURDIR)/bin:$(PATH)`, a Taskfile or mise `env:` entry, a justfile `export` or `[env(…)]`, a .env file). Matched on
 * any assignment of the name, exported or not (make exports on `export X`, `.EXPORT_ALL_VARIABLES` or the inherited
 * environment): a superset. Files are fingerprinted wherever they are; program and module directories inside the
 * workspace are fingerprinted with every file in them (outside ones are not the project's: the strict sandbox keeps
 * them read-only for a remembered run); a value only known at run time gives no remembering.
 */
const CODE_ENV_FILES = /^(?:BASH_ENV|ENV|PYTHONSTARTUP|LD_PRELOAD|DYLD_INSERT_LIBRARIES|BUNDLE_GEMFILE|GIT_CONFIG_GLOBAL|NPM_CONFIG_USERCONFIG|NPM_CONFIG_GLOBALCONFIG|NODE_REPL_EXTERNAL_MODULE)$/i;
const CODE_ENV_DIRS = /^(?:PATH|NODE_PATH|PYTHONPATH|PYTHONHOME|PYTHONUSERBASE|PERL5LIB|PERLLIB|RUBYLIB|LD_LIBRARY_PATH|DYLD_LIBRARY_PATH|DYLD_FRAMEWORK_PATH|CLASSPATH|GEM_PATH|GEM_HOME|ZDOTDIR)$/;
const CODE_ENV_OPTIONS = /^(?:NODE_OPTIONS|PERL5OPT|RUBYOPT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS)$/;
/** where a build file runs: make's $(CURDIR), just's justfile_directory(), task's {{.ROOT_DIR}} / {{.TASKFILE_DIR}} */
const HERE_PREFIX = /^(?:\$[({](?:CURDIR|PWD|shell pwd)[)}]|\$\{?PWD\}?|\{\{\s*(?:justfile_directory\(\)|invocation_directory\(\)|\.ROOT_DIR|\.TASKFILE_DIR|\.USER_WORKING_DIR|config_root)\s*\}\})/;

export function codeEnvRefs(text: string, bases: string[], root: string): { files: string[]; dirs: Named['dirs']; computed?: string } {
  const files: string[] = [];
  const dirs: Named['dirs'] = [];
  let computed: string | undefined;
  const inside = (p: string) => {
    const rel = path.relative(root, p);
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  // `NAME := v`, `export NAME = v`, `NAME: v` (YAML), `NAME = "v"` (TOML), `NAME=v` (.env), just `[env("NAME", "v")]`
  const assigns: { name: string; value: string }[] = [];
  for (const m of text.matchAll(/^[ \t]*(?:(?:export|override|set)[ \t]+|-[ \t]+)*["']?([A-Za-z_][A-Za-z0-9_]*)["']?[ \t]*(?::::=|::=|:=|\?=|\+=|!=|=|:(?=[ \t]|$))[ \t]*(.*)$/gm)) assigns.push({ name: m[1]!, value: m[2]! });
  for (const m of text.matchAll(/\benv\s*\(\s*["']([A-Za-z_]\w*)["']\s*,\s*("[^"\n]*"|'[^'\n]*')/g)) assigns.push({ name: m[1]!, value: m[2]! });
  for (const { name, value: raw } of assigns) {
    const isFile = CODE_ENV_FILES.test(name);
    const isDir = CODE_ENV_DIRS.test(name);
    const isOpts = CODE_ENV_OPTIONS.test(name);
    if (!isFile && !isDir && !isOpts) continue;
    const v = raw.replace(/[ \t]+#.*$/, '').trim().replace(/^(["'])([\s\S]*)\1$/, '$2').trim();
    if (!v) continue;
    // the value inherited from the environment (`$(PATH)`, `${PATH}`, `$PATH`, `$$PATH`, `{{.PATH}}`) names nothing new
    const inherited = (w: string) => w === `$(${name})` || w === `\${${name}}` || w === `$${name}` || w === `$$${name}` || w === `$\${${name}}` || w === `$$(${name})` || /^\{\{\s*\.?(?:env\.)?\w+\s*\}\}$/.test(w) && w.includes(name);
    const resolve = (w: string): string[] | null => {
      if (inherited(w)) return [];
      // the home directory (`$(HOME)/go/bin`) is known
      let rest = w.replace(/^(?:\$\$?\(HOME\)|\$\$?\{HOME\}|\$\$?HOME\b|\{\{\s*\.?(?:env\.)?HOME\s*\}\})/, process.env.HOME ?? '~');
      const h = rest.match(HERE_PREFIX);
      if (h) rest = rest.slice(h[0].length).replace(/^[\\/]/, '') || '.';
      if (/[$`]|\{\{/.test(rest)) return null;
      if (rest.startsWith('~')) return [path.join(process.env.HOME ?? '~', rest.slice(1))];
      return path.isAbsolute(rest) ? [rest] : bases.map((b) => path.resolve(b, rest));
    };
    const words = isDir ? v.split(/[:;]/) : isFile ? v.split(/[:\s]+/) : v.split(/\s+/);
    for (let i = 0; i < words.length; i++) {
      let w = words[i]!.trim();
      if (!w) continue;
      if (isOpts) {
        // options naming a file: `--require ./x.cjs`, `-r./x`, `--import=./x`, `-I lib`, `-javaagent:x.jar`
        const m = w.match(/^(-r|--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists|-I|-javaagent:|-agentpath:|-cp|-classpath)=?(.*)$/);
        if (!m) {
          if (/[$`]|\{\{/.test(w) && !inherited(w)) computed ??= `${name} is set to ${v}, only known when it runs`;
          continue;
        }
        w = m[2] || words[++i] || '';
        if (!w) continue;
        // a bare module name (`--require dotenv/config`) is a dependency in node_modules, not a project file
        if (/^(?:-r|--require|--import|--loader|--experimental-loader)$/.test(m[1]!) && !/^(?:\.{1,2}[\\/]|[\\/]|~|\$|\{\{)/.test(w)) continue;
      }
      const r = resolve(w);
      if (r === null) {
        computed ??= `${name} is set to ${v}, which names ${w}, only known when it runs`;
        continue;
      }
      for (const p of r) {
        if (!isDir) files.push(p);
        else if (inside(p)) dirs.push({ dir: p, recursive: false });
      }
    }
  }
  return { files, dirs, ...(computed ? { computed } : {}) };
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
export function buildConfigFingerprint(workspace: string, extra: string[] = [], more: { globs?: string[]; dirs?: string[] } = {}): Fingerprint {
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
    /** a glob's matches, listed again on every check (a new matching file changes the fingerprint) */
    const addGlob = (pattern: string) => {
      const k = `glob:${key(pattern)}`;
      if (entries.has(k)) return;
      const found = globFiles(pattern);
      entries.set(k, found.map(key).join('\0'));
      for (const f of found) add(f);
    };
    /** a directory whose files are code or configuration: its listing and every file in it (recursive: and below) */
    const addDir = (dir: string, recursive: boolean, depth = 0) => {
      const k = `dir:${key(dir)}`;
      if (entries.has(k)) return;
      let ents: fs.Dirent[] = [];
      try {
        ents = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        /* absent: the marker below */
      }
      entries.set(k, ents.map((e) => `${e.name}${e.isDirectory() ? '/' : ''}`).sort().join('\0'));
      for (const e of ents) {
        if (++seen > FINGERPRINT_LIMITS.entries) throw new Error(`the workspace has more than ${FINGERPRINT_LIMITS.entries} entries`);
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (recursive && !SKIP_DIRS.has(e.name)) {
            if (depth + 1 > FINGERPRINT_LIMITS.depth) throw new Error(`directories are nested deeper than ${FINGERPRINT_LIMITS.depth} levels`);
            addDir(p, true, depth + 1);
          }
        } else add(p);
      }
    };
    walk(root, 0);
    for (const f of extra) add(path.resolve(f));
    for (const g of more.globs ?? []) addGlob(g);
    for (const d of more.dirs ?? []) addDir(path.resolve(d), false);
    // the files build files name that the analysis does not follow (transitively, bounded by the file count)
    while (todo.length) {
      const { abs: f, taskfile } = todo.pop()!;
      const d = entries.get(key(f));
      if (d === 'absent' || d === 'dir' || d?.startsWith('special:')) continue;
      const kind = configKind(f, taskfile);
      if (!kind) continue;
      let text: string;
      try {
        text = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      const named = namedConfig(f, text, kind, root);
      if (named.computed) throw new Error(named.computed);
      for (const n of named.files) add(n, kind === 'task' && /\.ya?ml$/i.test(n));
      for (const g of named.globs) addGlob(g);
      for (const x of named.dirs) addDir(x.dir, x.recursive);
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
  /** `unknown` is only program-swapping settings (`swaps`): every file was read, the analysis went to its end. */
  onlySwaps?: boolean;
  /** The program-swapping settings found, with the files they name (final review, T410). */
  swaps: Swap[];
  /** What the analysis passed over that the fingerprint cannot cover (an `-include` only known when make runs). */
  gaps: string[];
  /** Every file the analysis read or tried to read (input to the fingerprint). */
  files: string[];
  /** Glob patterns whose matches the analysis read (listed again by the fingerprint). */
  globs: string[];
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
    const globs = new Set<string>();
    const gaps = new Set<string>();
    const swaps = new Map<string, Swap>();
    let first: ReturnType<typeof scriptBodies> | undefined;
    let unknown: string | undefined;
    /** an unknown that is not a program swap: remembering is not offered */
    let blocking = false;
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
          blocking = true;
          break;
        }
        const r = withReadLog(() => scriptBodies(t.command, t.cwd, workspace));
        for (const f of r.files) files.add(f);
        for (const g of r.globs) globs.add(g);
        for (const g of r.gaps) gaps.add(g);
        for (const s of r.value.swaps ?? []) swaps.set(`${s.why}\0${s.files.join('\0')}\0${s.unresolved ?? ''}`, s);
        first ??= r.value;
        if (r.value.unknown) {
          unknown ??= r.value.unknown;
          if (!r.value.onlySwaps) blocking = true;
        }
        for (const b of r.value.bodies) {
          if (!projectCodeRun(b.body)) continue;
          if (t.depth + 1 > FOLLOW_DEPTH) {
            unknown ??= `scripts run script runners nested more than ${FOLLOW_DEPTH} levels deep`;
            blocking = true;
            continue;
          }
          todo.push({ command: b.body, cwd: b.cwd, depth: t.depth + 1 });
        }
      }
    } catch (e) {
      unknown ??= `the analysis failed (${(e as Error).message})`;
      blocking = true;
    }
    const bodies = first?.bodies ?? [];
    return { bodies: bodies.slice(0, MAX_JUDGED), total: bodies.length, ...(unknown ? { unknown } : {}), ...(unknown && !blocking ? { onlySwaps: true } : {}), swaps: [...swaps.values()], gaps: [...gaps], files: [...files], globs: [...globs] };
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

// ------------------------------------------------------------ files the command line names (final review, T410)

/**
 * Options of the runners that name a configuration or code file (`file`) or a directory the runner reads its
 * configuration from (`dir`), by program. A value is taken attached (`-fX`, `--file=X`) or as the next word.
 */
const REF_OPTS: { progs: RegExp; file: string[]; dir: string[] }[] = [
  { progs: /^(?:npm|npx|pnpm|pnpx|yarn|yarnpkg|bun|bunx|corepack)$/, file: ['--userconfig', '--globalconfig', '--pnpmfile', '--global-pnpmfile', '--use-yarnrc', '--config.userconfig', '--config.globalconfig', '--config.pnpmfile'], dir: ['--prefix', '-C', '--dir', '--cwd', '--lockfile-dir'] },
  { progs: /^(?:g|b|p)?make$/, file: ['-f', '--file', '--makefile'], dir: ['-C', '--directory', '-I', '--include-dir'] },
  // T493 final review: `--shell P` (the program every recipe runs under; a bare name is found on PATH and names no
  // project file) and `--dotenv-filename F` (searched upwards: see commandLineRefs)
  { progs: /^just$/, file: ['-f', '--justfile', '--dotenv-path', '--shell'], dir: ['-d', '--working-directory'] },
  // T410 final review: `bun --config F` (bunfig: preload scripts …) and `deno … --config F` (deno.json: tasks, imports)
  { progs: /^(?:bun|bunx)$/, file: ['-c', '--config'], dir: [] },
  { progs: /^deno$/, file: ['-c', '--config', '--import-map', '--env-file', '--lock'], dir: ['--cwd'] },
  { progs: /^(?:task|go-task)$/, file: ['-t', '--taskfile'], dir: ['-d', '--dir'] },
  { progs: /^composer$/, file: [], dir: ['-d', '--working-dir'] },
  { progs: /^pdm$/, file: [], dir: ['-p', '--project'] },
  { progs: /^poetry$/, file: [], dir: ['-C', '--directory', '-P', '--project'] },
  { progs: /^mise$/, file: [], dir: ['-C', '--cd'] },
  { progs: /^rake$/, file: ['-f', '--rakefile', '-r', '--require'], dir: ['-C', '--directory', '-R', '--rakelibdir', '-I', '--libdir'] },
  { progs: /^tox$/, file: ['-c', '--conf'], dir: ['--root'] },
  { progs: /^nox$/, file: ['-f', '--noxfile'], dir: [] },
  { progs: /^gulp$/, file: ['-f', '--gulpfile'], dir: ['--cwd'] },
  { progs: /^grunt$/, file: ['--gruntfile'], dir: ['--base'] },
  { progs: /^turbo$/, file: [], dir: ['--cwd'] },
];
/** Environment on the line that names a configuration file a runner reads. */
const REF_ENV = /^(?:npm_config_userconfig|npm_config_globalconfig|npm_config_pnpmfile|COMPOSER|PIPENV_PIPFILE|PIPENV_DOTENV_LOCATION|MAKEFILES|BUNDLE_GEMFILE)$/i;

export interface CommandRefs {
  /** Files the command line names as configuration or code (to fingerprint). */
  files: string[];
  /** Directories it names (their build files are in the walk when they are inside the workspace). */
  dirs: string[];
  /** Why a named file or directory cannot be fingerprinted (computed). */
  unresolved?: string;
  /**
   * T410 final review: program and module directories the line puts in front (`PATH=./bin:$PATH make`), inside the
   * workspace: fingerprinted with every file in them.
   */
  codeDirs?: string[];
}

/**
 * The files and directories the command line names as configuration or code (`--userconfig F`, `make -f F -C D`,
 * `just --justfile F`, `NPM_CONFIG_USERCONFIG=F`, …), resolved against every directory the line may be in (cd's
 * included), and the files a runner loads implicitly (pipenv: `.env`). Nested code (`sh -c`, `$(…)`) is followed.
 */
export function commandLineRefs(command: string, cwd: string, root: string, depth = 0): CommandRefs {
  const out: CommandRefs = { files: [], dirs: [] };
  if (depth > NESTING_CAP) return { ...out, unresolved: 'commands nested too deeply' };
  let n: ReturnType<typeof normalizeCommand>;
  try {
    n = normalizeCommand(command);
  } catch {
    return out; // the classification already asks for an unparsable line; nothing it names is known
  }
  const dirs = new Set([cwd]);
  const resolveAll = (v: string): string[] => (computedWord(v) ? [] : v.startsWith('~') ? [path.join(process.env.HOME ?? '~', v.slice(1))] : [...dirs].map((d) => path.resolve(d, v)));
  const note = (v: string, kind: 'file' | 'dir') => {
    if (computedWord(v)) out.unresolved ??= `${v} is only known when the command runs`;
    for (const p of resolveAll(v)) (kind === 'file' ? out.files : out.dirs).push(p);
  };
  for (const c of n.commands) {
    const raw = c.rawArgv?.length ? c.rawArgv : c.argv;
    const prog = c.argv[0] ?? '';
    for (const to of c.chdir ?? []) for (const p of resolveAll(to)) dirs.add(p);
    if ((prog === 'cd' || prog === 'pushd') && raw[1] && !raw[1].startsWith('-')) {
      if (computedWord(raw[1])) out.unresolved ??= `the command changes to ${raw[1]}, only known when it runs`;
      for (const p of resolveAll(raw[1])) dirs.add(p);
      continue;
    }
    // T410 final review: code-loading and program-locating environment on the line (`PATH=./bin:$PATH make`,
    // `NODE_OPTIONS='-r ./x.cjs' npm test`, `BASH_ENV=./x.sh make`): the files and directories it names
    const envText = Object.entries(c.env ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).concat((/^(?:export|declare|typeset)$/.test(prog) ? raw.slice(1) : []).filter((w) => /^[A-Za-z_]\w*=/.test(w)).map((w) => w.replace(/=([\s\S]*)$/, (_m, v: string) => `=${JSON.stringify(v)}`))).join('\n');
    if (envText) {
      const e = codeEnvRefs(envText, [...dirs], root);
      out.files.push(...e.files);
      (out.codeDirs ??= []).push(...e.dirs.map((d) => d.dir));
      if (e.computed) out.unresolved ??= e.computed;
    }
    for (const w of [...(c.head ?? []), ...(/^(?:export|declare|typeset)$/.test(prog) ? raw.slice(1) : [])]) {
      const m = w.match(/^([A-Za-z_]\w*)=([\s\S]*)$/);
      if (m && REF_ENV.test(m[1]!)) for (const v of m[2]!.replace(/^(["'])([\s\S]*)\1$/, '$2').split(/\s+/).filter(Boolean)) note(v, 'file');
      // HOME / XDG_CONFIG_HOME on the line point the runners at another user configuration (T492): a directory named
      if (m && /^(?:HOME|XDG_CONFIG_HOME)$/.test(m[1]!) && m[2]) note(m[2].replace(/^(["'])([\s\S]*)\1$/, '$2'), 'dir');
    }
    // the runner of an exec or run form (`pnpm --dir x exec make`, `pipenv run x`, `pdm -p d run x`) reads its own options too
    const pm = (c.head ?? []).findIndex((w) => PM_HEADS.has(progName(w)) || PROJECT_CODE_RUNNERS.has(progName(w)));
    const argvs = pm >= 0 ? [(c.head ?? []).slice(pm), raw] : [raw];
    for (const argv of argvs) {
      const p = progName(argv[0] ?? '');
      const specs = REF_OPTS.filter((s) => s.progs.test(p));
      // pipenv loads the .env next to the Pipfile it finds (searched upwards): every candidate up to the workspace
      if (p === 'pipenv') for (const d0 of dirs) for (let x = d0, k = 0; k < 64; x = path.dirname(x), k++) {
        out.files.push(path.join(x, '.env'));
        if (x === root || path.dirname(x) === x || !x.startsWith(root + path.sep)) break;
      }
      for (const spec of specs) for (let i = 1; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === '--') break;
        for (const [kind, opts] of [['file', spec.file], ['dir', spec.dir]] as const) {
          for (const o of opts) {
            let v: string | undefined;
            if (a === o) v = argv[i + 1];
            else if (o.startsWith('--') && a.startsWith(`${o}=`)) v = a.slice(o.length + 1);
            else if (!o.startsWith('--') && a.startsWith(o) && a.length > o.length && !a.startsWith('--')) v = a.slice(o.length);
            if (v === undefined) continue;
            // a program found on PATH (`just --shell bash`) is not a project file
            if (o === '--shell' && !/[\\/]/.test(v)) continue;
            note(v, kind);
          }
        }
      }
      // T493 final review: `just --dotenv-filename F` is searched upwards from where just runs, like the setting
      if (p === 'just') for (let i = 1; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === '--') break;
        const v = a === '--dotenv-filename' ? argv[i + 1] : a.startsWith('--dotenv-filename=') ? a.slice('--dotenv-filename='.length) : undefined;
        if (v === undefined) continue;
        if (computedWord(v)) out.unresolved ??= `${v} is only known when the command runs`;
        else for (const d0 of dirs) for (let x = d0, k = 0; k < 64; x = path.dirname(x), k++) {
          out.files.push(path.resolve(x, v));
          if (x === root || path.dirname(x) === x || !x.startsWith(root + path.sep)) break;
        }
      }
    }
  }
  for (const inner of new Set([...n.shell, ...n.subst, ...n.commands.flatMap((c) => c.inner ?? [])])) {
    const r = commandLineRefs(inner, cwd, root, depth + 1);
    out.files.push(...r.files);
    out.dirs.push(...r.dirs);
    if (r.codeDirs?.length) (out.codeDirs ??= []).push(...r.codeDirs);
    out.unresolved ??= r.unresolved;
  }
  return { files: [...new Set(out.files)], dirs: [...new Set(out.dirs)], ...(out.unresolved ? { unresolved: out.unresolved } : {}), ...(out.codeDirs?.length ? { codeDirs: [...new Set(out.codeDirs)] } : {}) };
}

/**
 * Why "Always allow" is not offered for what the analysis and the command line show, or null (final review: whatever
 * decides what runs must be in the fingerprint, by construction):
 *  - the analysis could not tell everything (an `unknown` that is not a program-swapping setting: a bound, a file that
 *    cannot be read or parsed, a name or directory only known at run time), or passed over a gap (an `-include` only
 *    known when make runs);
 *  - a program-swapping setting names a file that cannot be resolved (computed, found on PATH) or that is outside the
 *    workspace;
 *  - the command line names a configuration file or directory only known at run time, or outside the workspace.
 * When null, `rememberedFiles` lists the files those name, which the fingerprint then covers.
 */
export function rememberingBlocked(a: ProjectCodeAnalysis, workspace: string, refs: CommandRefs): string | null {
  if (a.unknown && !a.onlySwaps) return `what it runs cannot be fully determined (${a.unknown}), so a later change could go unnoticed`;
  if (a.gaps.length) return `what it runs cannot be fully determined (${a.gaps[0]}), so a later change could go unnoticed`;
  const root = physicalPath(workspace);
  const inside = (p: string) => {
    const rel = path.relative(root, physicalPath(p));
    return !rel.startsWith('..') && !path.isAbsolute(rel);
  };
  for (const s of a.swaps) {
    if (s.unresolved) return `${s.why}: ${s.unresolved}, so a change to it could go unnoticed`;
    const out = s.files.find((f) => !inside(f));
    if (out) return `${s.why}: it names ${out}, outside the workspace, which the fingerprint cannot cover`;
  }
  if (refs.unresolved) return `the command names a file or directory that is only known when it runs (${refs.unresolved})`;
  const out = [...refs.files, ...refs.dirs].find((f) => !inside(f));
  if (out) return `the command names ${out}, outside the workspace, which the fingerprint cannot cover`;
  return null;
}

/** The files the program-swapping settings and the command line name: part of the fingerprint. */
export function rememberedFiles(a: ProjectCodeAnalysis, refs: CommandRefs): string[] {
  return [...new Set([...a.files, ...a.swaps.flatMap((s) => s.files), ...refs.files])];
}
