/**
 * R1 layer 1 (static): the files a shell command line will write, derived from
 * the command itself, so the permission engine can hold protected paths and
 * agent-control files for `bash` as it does for the file tools.
 *
 * Built on the G1 lexer (`approver/normalize.ts`): quotes, escapes, wrappers
 * (`sudo`, `env`, `nice`, `timeout`, `xargs` …), program-name spellings and
 * combined flags are already resolved, and `sh -c` / `$(…)` / `eval` code is
 * analysed recursively. A bare `cd DIR` moves later relative targets.
 *
 * It cannot be complete (`python -c`, scripts, `make`, `git stash pop` …): an
 * unknown program yields no targets, not "safe". Layer 2 (protectGuard.ts)
 * fingerprints the protected set around every command and restores it, and
 * layer 3 (the OS sandbox) mounts it read-only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execArgvs, FD_PROGRAMS, FIND_PROGRAMS, normalizeCommand, progName, type SimpleCommand } from '../approver/normalize.js';
import { sedEffects } from '../approver/sedScript.js';
import { patternByFlag, SEARCH_VALUE_FLAGS } from '../approver/readers.js';

export interface ShellWrite {
  /** Absolute path (lexically resolved against the command's cwd; symlinks are resolved by the caller). */
  path: string;
  /**
   * write: content or metadata changes; remove: the path (and everything under it) goes away; tree (round 5): any
   * file under the path may change (`find . -exec sed -i …`), so a directory holding protected files is refused;
   * some (round 6): files under the path selected by their content may change (`grep -rl x . | xargs sed -i`): the
   * path itself is checked like a write, protected files under it make the policy ask.
   */
  op: 'write' | 'remove' | 'tree' | 'some';
  /** The program or redirection that writes it, for messages. */
  by: string;
  /**
   * Round 7: for a find/fd delete or in-place edit narrowed by name/path tests, those tests (all must match) and the
   * start path as written: the policy tries them on the protected files under `path`.
   */
  select?: { tests: FindTest[]; start: string };
}

/** A positive find/fd test: find -name/-iname/-path/-ipath/-wholename/-regex/-iregex, fd's regex or glob pattern, fd -e. */
export interface FindTest {
  kind: 'name' | 'path' | 'regex' | 'fdregex' | 'fdglob' | 'ext';
  pattern: string;
  nocase: boolean;
}

/** Redirections that open a file for writing: `>f` `>>f` `>|f` `<>f` `>&f` `&>f` `&>>f`, with or without a descriptor (`1>&f`, T189). */
const FILE_REDIR = /^(?:\d*(?:>|>>|>\||<>|>&)|&>|&>>)$/;

/** Positional words of argv[1..], skipping options and the values of `valueOpts`. */
function positionals(args: string[], valueOpts: string[] = []): string[] {
  const out: string[] = [];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!ended && a === '--') {
      ended = true;
      continue;
    }
    if (!ended && a.startsWith('-') && a !== '-') {
      if (valueOpts.includes(a)) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

function optValue(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length - 1; i++) if (names.includes(args[i]!)) return args[i + 1];
  return undefined;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** T324: `~`, `~/x`, `$HOME/x` and `${HOME}/x` name the home directory, not `<cwd>/~/x`. */
export function expandHome(p: string): string {
  const home = os.homedir();
  return p
    .replace(/^(?:~|\$HOME(?![A-Za-z0-9_])|\$\{HOME(?:[:]?[-=+?][^}]*)?\})/, home) // round 4: ${HOME:-…}, ${HOME}x
    .replace(/^~([A-Za-z_][\w.-]*)(?=\/|$)/, (_m, name: string) => (name === path.basename(home) ? home : name === 'root' ? (process.platform === 'darwin' ? '/var/root' : '/root') : path.join(path.dirname(home), name)));
}

/** Round 4: a target that still holds an expansion after `~`/`$HOME` (`x$HOME/a`, `$OUT`, `$(…)`) is only known at run time. */
const computedTarget = (p: string) => /[$`]/.test(numericParams(p));
/** Round 6: `$$`, `$!`, `$PPID`, `$BASHPID`, `$RANDOM`, `$SECONDS` expand to digits (never a `/`): `/tmp/x.$$` stays in /tmp. */
const numericParams = (p: string) => p.replace(/\$(?:\$|!|\{(?:\$|!|PPID|BASHPID|RANDOM|SECONDS)\}|(?:PPID|BASHPID|RANDOM|SECONDS)(?![A-Za-z0-9_]))/g, '0');

/** Destination files of cp/mv/install/ln: `dest/basename(src)` when dest is an existing directory. */
function intoDest(cwd: string, srcs: string[], dest: string, forceDir: boolean): string[] {
  dest = expandHome(dest);
  const d = path.resolve(cwd, dest);
  if (forceDir || isDir(d) || dest.endsWith('/')) return srcs.length ? srcs.map((s) => path.join(d, path.basename(s.replace(/\/+$/, '')))) : [d];
  return [d];
}

function targetsOf(c: SimpleCommand, cwd: string): ShellWrite[] {
  const out: ShellWrite[] = [];
  const add = (p: string | undefined, op: ShellWrite['op'], by: string) => {
    if (p) p = expandHome(p);
    if (!p || p === '-' || /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(p)) return;
    // round 4: unknown, not skipped: the policy asks ("writes outside the workspace: <computed at run time>")
    if (computedTarget(p)) out.push({ path: `${UNKNOWN_CWD}/${p.replace(/^\/+/, '')}`, op, by });
    else out.push({ path: path.resolve(cwd, numericParams(p)), op, by });
  };
  // `2>&1`, `>&2`, `1>&-` duplicate or close a descriptor; any other word after `>&` is a file (bash writes it)
  for (const r of c.redirs) if (FILE_REDIR.test(r.op) && !(/>&$/.test(r.op) && /^\d+$|^-$/.test(r.target))) add(r.target, 'write', r.op.replace(/^\d+/, ''));
  const [prog, ...args] = c.argv;
  if (!prog) return out;
  switch (prog) {
    case 'tee':
      for (const p of positionals(args)) add(p, 'write', 'tee');
      break;
    case 'cp':
    case 'install':
    case 'ln':
    case 'mv': {
      const t = optValue(args, ['-t', '--target-directory']);
      const pos = positionals(args, ['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group']);
      if (prog === 'install' && args.includes('-d')) {
        for (const p of pos) add(p, 'write', prog);
        break;
      }
      const srcs = t ? pos : pos.slice(0, -1);
      const dests = t ? intoDest(cwd, srcs, t, true) : pos.length >= 2 ? intoDest(cwd, srcs, pos[pos.length - 1]!, false) : prog === 'ln' && pos.length === 1 ? [path.resolve(cwd, path.basename(pos[0]!))] : [];
      for (const d of dests) add(d, 'write', prog);
      // mv removes its sources (`mv tests tests.bak` replaces the protected directory)
      if (prog === 'mv') for (const s of srcs) add(s, 'remove', 'mv');
      break;
    }
    case 'rsync': {
      const pos = positionals(args, ['-e', '--rsh', '--exclude', '--include', '--filter', '-f', '--files-from', '--chmod', '--chown', '-B', '--block-size', '-T', '--temp-dir', '--partial-dir', '--backup-dir', '--suffix']).filter((p) => !/^[^/]*:/.test(p));
      if (pos.length >= 2) {
        const dest = pos[pos.length - 1]!;
        const del = args.some((a) => /^--del(?:ete(?:-\w+)?)?$/.test(a));
        add(dest, del ? 'remove' : 'write', 'rsync');
        if (args.includes('--remove-source-files')) for (const s of pos.slice(0, -1)) add(s, 'remove', 'rsync');
      }
      break;
    }
    case 'sed':
    case 'gsed':
    case 'perl':
    case 'ruby': {
      // T327: `w FILE` in a sed script (or the w flag of s///) writes FILE, -i or not
      if (prog !== 'perl' && prog !== 'ruby') for (const f of sedEffects(args).writes) add(f, 'write', 'sed w');
      if (!args.some((a) => a === '-i' || a === '--in-place' || /^-i\S/.test(a) || a.startsWith('--in-place'))) break;
      const valueOpts = prog === 'sed' ? ['-e', '--expression', '-f', '--file', '-l', '--line-length'] : ['-e', '-E', '-I', '-M', '-m', '-x', '-l', '-C', '-r'];
      let pos = positionals(args, valueOpts);
      const scriptGiven = args.some((a) => (prog === 'sed' ? ['-e', '--expression', '-f', '--file'] : ['-e', '-E']).includes(a));
      if (!scriptGiven) pos = pos.slice(1);
      for (const p of pos) add(p, 'write', `${prog} -i`);
      break;
    }
    case 'truncate':
      for (const p of positionals(args, ['-s', '--size', '-r', '--reference'])) add(p, 'write', 'truncate');
      break;
    case 'touch':
      for (const p of positionals(args, ['-r', '--reference', '-d', '--date', '-t'])) add(p, 'write', 'touch');
      break;
    case 'mkdir':
      // `mkdir -p` of a directory that exists changes nothing
      for (const p of positionals(args, ['-m', '--mode'])) if (!isDir(path.resolve(cwd, p))) add(p, 'write', 'mkdir');
      break;
    case 'chmod':
    case 'chown':
    case 'chgrp':
      for (const p of positionals(args, ['--reference']).slice(args.some((a) => a.startsWith('--reference')) ? 0 : 1)) add(p, 'write', prog);
      break;
    case 'shred':
      for (const p of positionals(args, ['-n', '--iterations', '-s', '--size'])) add(p, args.includes('-u') || args.includes('--remove') ? 'remove' : 'write', 'shred');
      break;
    case 'rm':
    case 'unlink':
    case 'rmdir':
      for (const p of positionals(args)) add(p, 'remove', prog);
      break;
    case 'dd':
      for (const a of args) if (a.startsWith('of=')) add(a.slice(3), 'write', 'dd');
      break;
    case 'curl': {
      const o = optValue(args, ['-o', '--output']);
      add(o, 'write', 'curl -o');
      break;
    }
    case 'wget': {
      add(optValue(args, ['-O', '--output-document']), 'write', 'wget -O');
      add(optValue(args, ['-P', '--directory-prefix']), 'write', 'wget -P');
      break;
    }
    // round 4: where archives are unpacked
    case 'unzip': {
      const d = optValue(args, ['-d']);
      add(d ?? '.', 'write', 'unzip -d');
      break;
    }
    case 'tar':
    case 'gtar':
    case 'bsdtar': {
      const extract = args.some((a) => a === '-x' || a === '--extract' || a === '--get' || /^x/.test(a) || /^-[A-Za-z]*x/.test(a));
      if (extract) add(optValue(args, ['-C', '--directory']) ?? '.', 'write', `${prog} -x`);
      break;
    }
    case '7z':
    case '7za': {
      const o = args.find((a) => /^-o./.test(a));
      if (args[0] === 'x' || args[0] === 'e') add(o ? o.slice(2) : '.', 'write', `${prog} ${args[0]}`);
      break;
    }
    case 'git': {
      let i = 0;
      let gcwd = cwd;
      while (i < args.length && args[i]!.startsWith('-')) {
        if (args[i] === '-C' && args[i + 1]) gcwd = path.resolve(gcwd, args[i + 1]!);
        i += ['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(args[i]!) ? 2 : 1;
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      const dd = rest.indexOf('--');
      // round 4: git clone URL DIR writes DIR
      if (sub === 'clone') {
        const pos = positionals(rest, ['-b', '--branch', '-o', '--origin', '--depth', '-c', '--config', '--reference', '--separate-git-dir', '-u', '--upload-pack', '--template', '--filter', '-j', '--jobs', '--shallow-since', '--shallow-exclude']);
        if (pos[1]) out.push(...(computedTarget(expandHome(pos[1])) ? [{ path: `${UNKNOWN_CWD}/${pos[1]}`, op: 'write' as const, by: 'git clone' }] : [{ path: path.resolve(gcwd, expandHome(pos[1])), op: 'write' as const, by: 'git clone' }]));
      }
      // T326: `--output FILE` (log, show, diff, format-patch …) and `-o` of format-patch (a directory) and archive write files
      for (let k = 0; k < rest.length && (dd < 0 || k < dd); k++) {
        if ((rest[k] === '--output' || rest[k] === '--output-directory') && rest[k + 1]) add(rest[k + 1], 'write', `git ${sub} ${rest[k]}`);
        else if (rest[k] === '-o' && rest[k + 1] && (sub === 'format-patch' || sub === 'archive')) add(rest[k + 1], 'write', `git ${sub} -o`);
        else if (/^-o./.test(rest[k]!) && (sub === 'format-patch' || sub === 'archive')) add(rest[k]!.slice(2), 'write', `git ${sub} -o`);
      }
      if (sub === 'checkout' || sub === 'restore') {
        const pos = dd >= 0 ? rest.slice(dd + 1) : positionals(rest, ['-s', '--source', '-b', '-B', '--conflict']).filter((p) => fs.existsSync(path.resolve(gcwd, p)));
        for (const p of pos) out.push({ path: path.resolve(gcwd, p), op: 'write', by: `git ${sub}` });
      } else if (sub === 'rm' || sub === 'mv') {
        const pos = positionals(rest);
        for (const p of sub === 'rm' ? pos : pos.slice(0, -1)) out.push({ path: path.resolve(gcwd, p), op: 'remove', by: `git ${sub}` });
        if (sub === 'mv' && pos.length >= 2) for (const d of intoDest(gcwd, pos.slice(0, -1), pos[pos.length - 1]!, false)) out.push({ path: d, op: 'write', by: 'git mv' });
      }
      break;
    }
  }
  if (FIND_PROGRAMS.has(prog) || FD_PROGRAMS.has(prog)) out.push(...findWrites(c, cwd));
  return out;
}

/** Programs that find -exec / fd -x / xargs may run on the found files without changing them (as the floor's list). */
const READ_ONLY_EXEC = new Set(['grep', 'egrep', 'fgrep', 'rg', 'wc', 'ls', 'cat', 'head', 'tail', 'file', 'stat', 'du', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'cksum', 'basename', 'dirname', 'echo', 'printf', 'realpath', 'readlink', 'test', '[', 'true', 'false', 'cmp', 'diff']);
const REMOVERS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'mv', 'srm']);

/**
 * T325: find/gfind/bfs `-delete`, and find -exec / fd -x of anything but a read-only program, change files under their
 * start paths. Without a selecting test the whole tree is affected (`find tests -delete`, `find . -exec rm {} +`), so
 * each start path is a 'remove' (a directory holding protected files is refused); with one (`-name x`) each start
 * path is a 'write' (refused when the path itself is protected or controls the agent).
 */
function findWrites(c: SimpleCommand, cwd: string): ShellWrite[] {
  const [prog, ...args] = c.argv;
  const runs = execArgvs(c.argv);
  const changing = runs.filter((r) => !READ_ONLY_EXEC.has(progName(r[0]!)) || r[0]!.includes('/'));
  const deletes = FIND_PROGRAMS.has(prog!) && args.includes('-delete');
  if (!deletes && !changing.length) return [];
  let starts: string[];
  let filtered: boolean;
  const tests: FindTest[] = [];
  if (FIND_PROGRAMS.has(prog!)) {
    let k = 0;
    while (k < args.length && /^-[HLP]$|^-[DO]/.test(args[k]!)) k += /^-[DO]$/.test(args[k]!) ? 2 : 1;
    starts = [];
    for (; k < args.length && !/^[-(!]/.test(args[k]!); k++) starts.push(args[k]!);
    filtered = findNarrows(args.slice(k), tests);
  } else {
    // fd [options] [pattern] [paths…]; the exec part is everything after -x/-X
    const at = args.findIndex((a) => /^(?:-x|--exec|-X|--exec-batch)$/.test(a));
    const before = at < 0 ? args : args.slice(0, at);
    const pos: string[] = [];
    for (let k = 0; k < before.length; k++) {
      const a = before[k]!;
      // (`-g`/`--glob` is a flag: the pattern stays positional)
      if (/^(?:-e|--extension|-t|--type|-E|--exclude|-d|--max-depth|--min-depth|--exact-depth|-S|--size|--changed-within|--changed-before|-o|--owner|--search-path|--base-directory|-j|--threads|--max-results|--format)$/.test(a)) {
        if (a === '--search-path' && before[k + 1]) pos.push('', before[k + 1]!);
        k++;
      } else if (!a.startsWith('-')) pos.push(a);
    }
    const pattern = pos[0];
    starts = pos.slice(1).filter(Boolean);
    // round 5/6: only a name pattern with a literal part (regex, or glob with -g) and -e narrow; -t, -S, --changed-*
    // and -E (an exclusion) do not
    const glob = before.some((a) => a === '-g' || a === '--glob');
    filtered = (pattern !== undefined && hasLiteral(pattern, glob ? 'glob' : 'regex', false)) || before.some((a) => a === '-e' || a === '--extension');
    const ignoreCase = before.some((a) => a === '-i' || a === '--ignore-case') || (!before.some((a) => a === '-s' || a === '--case-sensitive') && pattern !== undefined && pattern === pattern.toLowerCase());
    if (pattern !== undefined && pattern !== '') tests.push({ kind: glob ? 'fdglob' : 'fdregex', pattern, nocase: ignoreCase });
    for (let k = 0; k < before.length; k++) if ((before[k] === '-e' || before[k] === '--extension') && before[k + 1]) tests.push({ kind: 'ext', pattern: before[k + 1]!.replace(/^\./, ''), nocase: true });
  }
  if (!starts.length) starts = ['.'];
  const removing = deletes || changing.some((r) => REMOVERS.has(progName(r[0]!)));
  const by = deletes ? `${prog} -delete` : `${prog} ${changing[0]![0]}`;
  // round 5: an in-place editor (sed -i, perl -pi, tee, truncate …) on every match changes every file under the start
  // paths: a 'tree' write, refused when protected files are under them
  const op: ShellWrite['op'] = filtered ? 'write' : removing ? 'remove' : 'tree';
  return starts.map((s) => ({ path: path.resolve(cwd, expandHome(s)), op, by, ...(filtered && tests.length ? { select: { tests, start: s } } : {}) }));
}

/**
 * Round 6: does a find pattern name something, i.e. keep a literal part once its wildcards are gone? `*`, `?*`,
 * `[a-z]*`, `.*` (regex), `./*` (path) do not; `*.pyc`, `__pycache__`, `.*\.ts` do. An alternation (`a|.*`) does not.
 */
export function hasLiteral(pattern: string, kind: 'glob' | 'regex', isPath: boolean): boolean {
  let rest: string;
  if (kind === 'glob') rest = pattern.replace(/\[[^\]]*\]/g, '').replace(/\\(.)/g, '$1').replace(/[*?]/g, '');
  else {
    if (/(?<!\\)\|/.test(pattern)) return false;
    rest = pattern
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\{\d*,?\d*\}/g, '')
      .replace(/\\(.)/g, '\u0000$1')
      .replace(/[.^$()*+?]/g, '')
      .replace(/\u0000/g, '');
  }
  if (isPath) rest = rest.replace(/[./]/g, '');
  return rest.length > 0;
}

/**
 * Round 6: does a find expression narrow which files it touches by name or path? Only when some name/path test with a
 * literal part is in force on every branch: none of it under `-not`/`!` (also a negated `( … )`), and no `-o`/`-or`
 * anywhere (an OR branch can select everything).
 */
function findNarrows(expr: string[], tests: FindTest[] = []): boolean {
  if (expr.some((a) => a === '-o' || a === '-or' || a === ',')) return false;
  const negStack: boolean[] = [];
  let negNext = false;
  let narrows = false;
  for (let k = 0; k < expr.length; k++) {
    const a = expr[k]!;
    const negated = negStack.includes(true);
    if (a === '!' || a === '-not') {
      negNext = true;
      continue;
    }
    if (a === '(') {
      negStack.push(negNext);
      negNext = false;
      continue;
    }
    if (a === ')') {
      negStack.pop();
      continue;
    }
    const m = /^-(i?name|i?path|i?wholename|i?lname|i?regex|samefile)$/.exec(a);
    if (m) {
      const v = expr[k + 1] ?? '';
      k++;
      const kind = /regex/.test(m[1]!) ? 'regex' : 'glob';
      if (!negNext && !negated && (m[1] === 'samefile' || hasLiteral(v, kind, /path|wholename|regex/.test(m[1]!)))) narrows = true;
      if (!negNext && !negated && m[1] !== 'samefile' && !/lname/.test(m[1]!)) tests.push({ kind: /regex/.test(m[1]!) ? 'regex' : /name$/.test(m[1]!) && !/wholename/.test(m[1]!) ? 'name' : 'path', pattern: v, nocase: m[1]!.startsWith('i') });
    }
    negNext = false;
  }
  return narrows;
}

/** Programs that change the files they are given (for xargs / parallel input, round 4). */
const WRITERS = new Set([...REMOVERS, 'cp', 'truncate', 'tee', 'dd', 'chmod', 'chown', 'chgrp', 'ln', 'touch', 'install', 'sed', 'gsed', 'perl', 'patch']);

/**
 * T325: `… | xargs rm` (and parallel) changes the files its input names.
 *  - Input from a literal `echo`/`printf` or `parallel … ::: a b`: those words, exactly.
 *  - Input from anything else (`ls tests/*`, `git ls-files tests`, `find …`, `cat list`, `< list`, `-a list`, no pipe):
 *    round 4, fail closed: the literal path words of the source (its arguments, find/fd start paths) are written
 *    (a protected one is refused), and so is a target only known at run time (the policy asks).
 */
function xargsWrites(c: SimpleCommand, prev: SimpleCommand | undefined, cwd: string): ShellWrite[] {
  const viaXargs = !!c.wrappers?.includes('xargs');
  const viaParallel = !!c.wrappers?.includes('parallel');
  const prog = c.argv[0];
  if ((!viaXargs && !viaParallel) || !prog || !WRITERS.has(prog)) return [];
  const op: ShellWrite['op'] = REMOVERS.has(prog) ? 'remove' : 'write';
  const by = `${viaXargs ? 'xargs' : 'parallel'} ${prog}`;
  const at = (x: string): ShellWrite => (computedTarget(expandHome(x)) ? { path: `${UNKNOWN_CWD}/${x}`, op, by } : { path: path.resolve(cwd, expandHome(x)), op, by });
  // parallel … ::: words: literal
  const sep = c.argv.findIndex((a) => a === ':::');
  if (viaParallel && sep >= 0) return c.argv.slice(sep + 1).filter((a) => !/^:::/.test(a)).map(at);
  const piped = prev && (prev.sep === '|' || prev.sep === '|&');
  const fromFile = c.redirs.some((r) => /^\d*<(?!<)/.test(r.op)) || (c.head ?? []).some((a) => /^(?:-a|--arg-file)/.test(a));
  const p = piped ? prev!.argv[0] : undefined;
  if (piped && (p === 'echo' || p === 'printf') && !fromFile) return prev!.argv.slice(1).filter((a) => !/^-[neE]+$/.test(a)).flatMap((a) => a.split(/\s+/)).filter(Boolean).map(at);
  // round 5: `grep -rl … PATHS` / `rg -l … PATHS` print file names under their path arguments (default .): every file
  // under them is a candidate, as for an unfiltered find
  // round 6: selected by content, so an editor on them is a 'some' write (the policy asks when protected files are
  // under the paths); a delete keeps the hard deny
  if (piped && !fromFile && p && /^(?:grep|egrep|fgrep|rg|ag|ack)$/.test(p)) {
    const g = grepPaths(prev!.argv);
    if (g) return g.map((x) => ({ ...at(x), op: REMOVERS.has(prog) ? ('remove' as const) : ('some' as const) }));
  }
  // find / fd print file names under their start paths: as precise as `find … -exec` (T325)
  if (piped && !fromFile && p && (FIND_PROGRAMS.has(p) || FD_PROGRAMS.has(p))) {
    const as = findWrites({ ...prev!, argv: [...prev!.argv, ...(FIND_PROGRAMS.has(p) ? ['-exec', prog, '{}', '+'] : ['-X', prog])] }, cwd);
    return as.map((w) => ({ ...w, by }));
  }
  const out: ShellWrite[] = [{ path: `${UNKNOWN_CWD}/<${by} input>`, op: 'write', by: `${by} on input only known at run time` }];
  if (piped && p) {
    const args = prev!.argv.slice(1);
    let names: string[];
    if (FIND_PROGRAMS.has(p)) {
      const end = args.findIndex((a) => /^[-(!]/.test(a));
      names = end < 0 ? args : args.slice(0, end);
      if (!names.length) names = ['.'];
    } else names = args.filter((a) => !a.startsWith('-'));
    for (const x of names) out.push({ ...at(x), op: 'write' });
  }
  return out;
}

/** The path operands of a recursive grep / rg / ag / ack that lists files (`-l`, `-L`, `--files`), or undefined. */
function grepPaths(argv: string[]): string[] | undefined {
  const [p, ...args] = argv;
  const recursive = p === 'rg' || p === 'ag' || p === 'ack' || args.some((a) => a === '-r' || a === '-R' || a === '--recursive' || a === '--dereference-recursive' || /^-[A-Za-z]*[rR]/.test(a));
  if (!recursive) return undefined;
  const values = SEARCH_VALUE_FLAGS[p!] ?? new Set<string>();
  const pos: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (a === '--') {
      pos.push(...args.slice(k + 1));
      break;
    }
    if (a.startsWith('-')) {
      if (values.has(a)) k++;
      continue;
    }
    pos.push(a);
  }
  const paths = patternByFlag(p!, args) ? pos : pos.slice(1);
  return paths.length ? paths : ['.'];
}

/**
 * Stands in for a working directory that is only known at run time (`cd $X`, `cd -`, a computed target): a relative
 * target written after it resolves under this name, which is outside every workspace, so the policy asks
 * ("the command writes outside the workspace") instead of trusting the directory the command started in.
 */
export const UNKNOWN_CWD = '/__tug_unknown_cwd__';

/** Where `cd ARGS` goes, or null when that is only known at run time. `cd` alone and `cd ~` go home; `cd -` and `cd ~-` (the previous directory) are unknown. */
export function cdTarget(dir: string, args: string[]): string | null {
  const a = args.filter((x) => !/^-[LPe@]+$/.test(x) && x !== '--');
  if (a.length === 0) return os.homedir();
  if (a.length > 1) return null;
  const t = a[0]!;
  if (t === '~' || t.startsWith('~/')) return path.resolve(os.homedir(), t.slice(2));
  if (t === '-' || /[$`~*?[{]/.test(t)) return null;
  return path.resolve(dir, t);
}

/** Every file a command line writes or removes that can be known without running it. */
export function shellWriteTargets(command: string, cwd: string, depth = 0): ShellWrite[] {
  const n = normalizeCommand(command);
  const out: ShellWrite[] = [];
  let dir = cwd;
  let unknown = false;
  // T126: pushd/popd keep a directory stack (an entry is null when that directory was unknown)
  const stack: (string | null)[] = [];
  let stackKnown = true;
  const moveTo = (args: string[]) => {
    const to = cdTarget(dir, args);
    if (to === null) unknown = true;
    else {
      dir = to;
      // an absolute cd re-anchors a directory that was unknown; a relative one after an unknown stays unknown
      if (args.some((x) => path.isAbsolute(x) || x === '~' || x.startsWith('~/')) || !args.filter((x) => !x.startsWith('-')).length) unknown = false;
    }
  };
  // round 4: code only known at run time (a computed program, a shell fed by a pipe, an alias …) writes who knows what
  if (n.dynamic.length) out.push({ path: `${UNKNOWN_CWD}/<code computed at run time>`, op: 'write', by: `code only known at run time (${n.dynamic[0]})` });
  // round 4: with CDPATH set (inline or exported, or inherited) or cdable_vars on, a relative `cd x` can go anywhere
  const cdAnywhere = !!process.env.CDPATH || /(?:^|[\s;&|(])(?:(?:export|declare|typeset|local|readonly)\s+(?:-\w+\s+)*)?CDPATH=/.test(command) || /\bshopt\s+(?:-\w+\s+)*-s\s+(?:\w+\s+)*cdable_vars\b/.test(command);
  for (const [ci, c] of n.commands.entries()) {
    const prog = c.argv[0];
    if ((prog === 'cd' || prog === 'pushd') && cdAnywhere && c.argv.slice(1).some((x) => !x.startsWith('-') && !path.isAbsolute(x) && !/^(?:\.\.?(?:\/|$)|~)/.test(x))) {
      unknown = true;
      if (prog === 'pushd') stackKnown = false;
      continue;
    }
    if (prog === 'cd') {
      moveTo(c.argv.slice(1));
      continue;
    }
    if (prog === 'pushd') {
      const args = c.argv.slice(1);
      // `pushd` alone swaps the top two entries, `pushd +N` / `-N` rotates the stack and `pushd -n` (round 3) changes
      // the stack but not the directory: none is modelled, so the directory and the stack become unknown
      if (!args.length || args.some((x) => /^[+-]/.test(x))) {
        unknown = true;
        stackKnown = false;
      } else {
        stack.push(unknown ? null : dir);
        moveTo(args);
      }
      continue;
    }
    if (prog === 'popd' || prog === 'dirs') {
      if (prog === 'dirs') {
        // `dirs -c` clears the stack; a plain `dirs` only prints it
        if (c.argv.length > 1) stackKnown = false;
        continue;
      }
      const back = c.argv.length === 1 && stackKnown && stack.length ? stack.pop() : null;
      if (back === null || back === undefined) {
        unknown = true;
        stackKnown = false;
      } else {
        dir = back;
        unknown = false;
      }
      continue;
    }
    out.push(...targetsOf(c, dir), ...xargsWrites(c, n.commands[ci - 1], dir));
    // after a `cd` we cannot follow the relative targets also land under an unknown directory: policy asks for those
    if (unknown) out.push(...[...targetsOf(c, UNKNOWN_CWD), ...xargsWrites(c, n.commands[ci - 1], UNKNOWN_CWD)].filter((w) => w.path.startsWith(UNKNOWN_CWD)));
  }
  if (depth < 4) for (const inner of [...n.shell, ...n.subst, ...n.execs]) out.push(...shellWriteTargets(inner, dir, depth + 1));
  return out;
}
