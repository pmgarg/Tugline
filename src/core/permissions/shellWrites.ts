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
import { braceExpand, execArgvs, FD_PROGRAMS, FIND_PROGRAMS, normalizeCommand, progName, scopeActions, type SimpleCommand } from '../approver/normalize.js';
import picomatch from 'picomatch';
import { sedEffects } from '../approver/sedScript.js';
import { patternByFlag, READ_ONLY_PROGRAMS, SEARCH_VALUE_FLAGS } from '../approver/readers.js';
import { genericOutputs, NAMED_WRITERS, namedWrites } from './shellWriters.js';

export interface ShellWrite {
  /** Absolute path (lexically resolved against the command's cwd; symlinks are resolved by the caller). */
  path: string;
  /**
   * write: content or metadata changes; remove: the path (and everything under it) goes away; tree (round 5): any
   * file under the path may change (`find . -exec sed -i …`), so a directory holding protected files is refused;
   * some (round 6): files under the path selected by their content may change (`grep -rl x . | xargs sed -i`): the
   * path itself is checked like a write, protected files under it make the policy ask.
   * maybe (T441): a program the analysis does not know was given this path: it may write it. Only a protected path
   * makes the policy ask (not a hard deny, not "outside the workspace"); every other consumer ignores it.
   */
  op: 'write' | 'remove' | 'tree' | 'some' | 'maybe';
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
    // (T442: `~` only on its own or before `/`: `~root/x` is root's home, not `$HOME` + `root/x`)
    .replace(/^(?:~(?=\/|$)|\$HOME(?![A-Za-z0-9_])|\$\{HOME(?:[:]?[-=+?][^}]*)?\})/, home) // round 4: ${HOME:-…}, ${HOME}x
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

function targetsOf(c: SimpleCommand, cwd: string, braced = false, globbed = false): ShellWrite[] {
  // T447 (fuzz): a glob that matches nothing is left as written, or with `shopt -s nullglob` on the line removed, which
  // moves the words after it (`sort -uo .git/x? notes.txt` sorts into notes.txt): then the targets of both
  if (!globbed && NULLGLOB) {
    const unmatched = (w: string) => /[*?[]/.test(w) && !c.quotedGlob?.includes(w) && !/[\s{}$`]/.test(w) && globNames(cwd, w)[0] === w && !fs.existsSync(path.resolve(cwd, expandHome(w)));
    const drop = (ws: string[] | undefined) => ws?.filter((w, k) => k === 0 || !unmatched(w));
    if (c.argv.slice(1).some(unmatched)) return [...targetsOf(c, cwd, braced, true), ...targetsOf({ ...c, argv: drop(c.argv)!, ...(c.rawArgv ? { rawArgv: drop(c.rawArgv) } : {}) }, cwd, braced, true)];
  }
  // T345: bash brace-expands the words before the program sees them (`mv x {a,b}` moves x and a into b): the targets
  // of the expanded words, and (for sh, which does not expand) of the words as written
  if (!braced && c.argv.slice(1).some((a) => braceExpand(a).length > 1)) {
    const expanded = [c.argv[0]!, ...c.argv.slice(1).flatMap((a) => braceExpand(a))];
    return [...targetsOf({ ...c, argv: expanded }, cwd, true, globbed), ...targetsOf(c, cwd, true, globbed)];
  }
  const out: ShellWrite[] = [];
  const add = (p: string | undefined, op: ShellWrite['op'], by: string, shellWord = true): void => {
    // T345 (fuzz): bash expands braces before anything else (`rm {tests/a.test.ts,x}` removes tests/a.test.ts); a
    // path inside interpreter code is not a shell word: it is also the literal name (python's open() does not expand)
    // (sh, which is dash on many systems, does not brace-expand either: the literal word counts as well)
    // T445 (fuzz): a word whose `$` was quoted (`tee '$HOME/.bashrc'`) names that literal file (as well: the same text
    // may also be written unquoted elsewhere on the line)
    if (p && op !== 'maybe' && c.literal?.includes(p)) out.push({ path: path.resolve(cwd, p), op, by: `${by} (literal name)` });
    // T446 (fuzz): after `=` in an argument (`dd of=~/x`, `--output=~/x`) bash expands `~` but sh (dash) does not, so
    // the literal `./~/x` is a target too
    if (p && op !== 'maybe' && /^~/.test(p) && (c.rawArgv ?? c.argv).slice(1).some((w) => w.endsWith(`=${p}`))) out.push({ path: path.resolve(cwd, p), op, by: `${by} (if ~ is not expanded)` });
    const forms = p ? braceExpand(p) : [];
    if (p && (forms.length > 1 || (!shellWord && /[*?[]/.test(p))) && !computedTarget(p)) out.push({ path: path.resolve(cwd, expandHome(p)), op, by });
    if (forms.length > 1) return forms.forEach((f) => add(f, op, by));
    // T346 (fuzz): `DIR/{}` (cp -t DIR / mv -t DIR run by find -exec or fd -x) is each found file's name inside DIR
    if (p && /\/\{\}$/.test(p) && p !== '/{}') return add(p.slice(0, -3) || '/', 'tree', by);
    if (p) p = expandHome(p);
    if (!p || p === '-' || /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(p)) return;
    // (an unknown program's computed argument says nothing)
    if (op === 'maybe' && computedTarget(p)) return;
    // round 4: unknown, not skipped: the policy asks ("writes outside the workspace: <computed at run time>")
    if (computedTarget(p)) out.push({ path: `${UNKNOWN_CWD}/${p.replace(/^\/+/, '')}`, op, by });
    else out.push({ path: path.resolve(cwd, numericParams(p)), op, by });
  };
  // `2>&1`, `>&2`, `1>&-` duplicate or close a descriptor; any other word after `>&` is a file (bash writes it)
  // (a process substitution `> >(cmd)` is a pipe, not a file: its code is analysed as code)
  for (const r of c.redirs) if (FILE_REDIR.test(r.op) && !(/>&$/.test(r.op) && /^\d+$|^-$/.test(r.target)) && !/^[<>]\(/.test(r.target)) add(r.target, 'write', r.op.replace(/^\d+/, ''), false); // (bash does not brace-expand a redirection target: the literal name counts too)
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
      // T345: sources are brace-expanded before cp/mv see them (`mv {a,b} dir` moves dir/a and dir/b)
      // (and globbed: `mv notes.tx[t] docs` moves docs/notes.txt)
      const srcs = (t ? pos : pos.slice(0, -1)).flatMap((x) => braceExpand(x)).flatMap((x) => globNames(cwd, x));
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
      // (perl/ruby keep `-pi.bak` as one word: an option cluster with i is in place too)
      const cluster = prog === 'perl' || prog === 'ruby' ? /^-[A-Za-z]*i/ : /^-i/;
      if (!args.some((a) => a === '--in-place' || cluster.test(a) || a.startsWith('--in-place'))) break;
      const valueOpts = prog === 'sed' ? ['-e', '--expression', '-f', '--file', '-l', '--line-length'] : ['-e', '-E', '-I', '-M', '-m', '-x', '-l', '-C', '-r'];
      let pos = positionals(args, valueOpts);
      const scriptGiven = args.some((a) => (prog === 'sed' ? ['-e', '--expression', '-f', '--file'] : ['-e', '-E']).includes(a));
      if (!scriptGiven) pos = pos.slice(1);
      for (const p of pos) add(p, 'write', `${prog} -i`);
      // T356 (fuzz): `-iSUFFIX` / `--in-place=SUFFIX` also writes a backup: FILE+SUFFIX, or SUFFIX with `*` replaced by
      // the file's name (which may put it in another directory)
      const suffix = (c.rawArgv?.slice(1) ?? args).map((a) => (prog === "perl" ? /^-[A-Za-z]*i(.+)$/ : /^-i(.+)$/).exec(a)?.[1] ?? /^--in-place=(.+)$/.exec(a)?.[1]).find((x) => x !== undefined && !x.startsWith('-'));
      if (suffix && (prog === 'sed' || prog === 'gsed' || prog === 'perl')) for (const p of pos.flatMap((x) => globNames(cwd, x))) add(suffix.includes('*') ? path.join(path.dirname(p), suffix.replace(/\*/g, path.basename(p))) : p + suffix, 'write', `${prog} -i backup`);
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
      // T441: every -o (one per URL), inside --output-dir when one is given
      const outDir = optValue(args, ['--output-dir']);
      for (let k = 0; k < args.length - 1; k++) if (args[k] === '-o' || args[k] === '--output') add(outDir !== undefined && !path.isAbsolute(expandHome(args[k + 1]!)) ? path.join(outDir, args[k + 1]!) : args[k + 1], 'write', 'curl -o');
      // T352 (fuzz): -O / --remote-name saves under the URL's file name (in --output-dir, else the cwd); -J lets the
      // server choose the name: only known at run time
      if (args.some((a) => a === '-O' || a === '--remote-name' || a === '--remote-name-all')) {
        const dir = optValue(args, ['--output-dir']) ?? '.';
        if (args.some((a) => a === '-J' || a === '--remote-header-name')) out.push({ path: `${UNKNOWN_CWD}/<name chosen by the server>`, op: 'write', by: 'curl -J' });
        for (const u of args.filter((a) => /^[a-z][\w+.-]*:\/\//i.test(a))) add(path.join(dir, urlFileName(u)), 'write', 'curl -O');
      }
      break;
    }
    case 'wget': {
      const o = optValue(args, ['-O', '--output-document']);
      const dir = optValue(args, ['-P', '--directory-prefix']);
      add(o, 'write', 'wget -O');
      add(dir, 'write', 'wget -P');
      // T352 (fuzz): without -O, wget saves each URL under its file name (in -P DIR, else the cwd); a name chosen by the
      // server (--content-disposition, -r, -i) is only known at run time
      if (o === undefined) {
        if (args.some((a) => /^(?:--content-disposition|-r|--recursive|-m|--mirror|-i|--input-file|-x|--force-directories|-nH)$/.test(a))) out.push({ path: `${UNKNOWN_CWD}/<names chosen by wget>`, op: 'write', by: 'wget' });
        for (const u of args.filter((a) => /^[a-z][\w+.-]*:\/\//i.test(a))) add(path.join(dir ?? '.', urlFileName(u)), 'write', 'wget');
      }
      break;
    }
    // round 4: where archives are unpacked (unzip: shellWriters.ts)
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
      // T342 (fuzz): `git config --global KEY VALUE` writes ~/.gitconfig, `--file F` F, `--system` /etc/gitconfig (and
      // --unset, --add, -e … too); the repository's own config is the adoption guard's (see gitConfigTarget)
      if (sub === 'config') {
        const t = gitConfigTarget(rest, gcwd, globalGitDir(args.slice(0, i), cwd));
        if (t) add(t, 'write', 'git config');
      }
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
  // T441: the files other programs write because the command line names them (output options, output operands,
  // prefixes, in-place rewrites, archives, patches): one table (shellWriters.ts); a program no table knows that gets a
  // long output option (`--output F`) writes F too
  // (bash expands globs before the program sees them: `bzip2 tests/*.ts` compresses each match)
  const raw = (c.rawArgv?.length ? c.rawArgv : c.argv).flatMap((w, k) => (k > 0 && /[*?[]/.test(w) && !/[\s{}$]/.test(w) && !c.quotedGlob?.includes(w) ? globNames(cwd, w) : [w]));
  const stdin = c.redirs.find((r) => r.op === '<')?.target;
  const named = NAMED_WRITERS.has(prog) ? namedWrites(raw, cwd, stdin) : undefined;
  for (const x of named?.writes ?? []) add(x.path, x.op, x.by);
  if (named?.unknown) out.push({ path: `${UNKNOWN_CWD}/<files named at run time>`, op: 'write', by: named.unknown });
  if (!NAMED_WRITERS.has(prog) && !HANDLED.has(prog)) {
    for (const x of genericOutputs(raw)) add(x.path, x.op, x.by);
    // T441: a program the analysis does not know at all, given a path: it may write it (the policy asks only when the
    // path is protected; readers, runners and the programs above never get this)
    if (!KNOWN_NON_WRITERS.has(prog) && !c.wrappers?.includes('xargs')) for (const a of maybePaths(raw.slice(1))) add(a, 'maybe', `${prog}, which this check does not know`);
  }
  // T348 (fuzz): inline interpreter code that writes or deletes files (`python3 -c "open('x','w')"`, `os.remove`,
  // `shutil.rmtree`, `perl -e 'unlink "x"'`, `fs.writeFileSync` …): the path arguments of those calls are targets; a
  // path that is not a string literal is only known at run time (the policy asks)
  const code = inlineCode(c.argv);
  if (code !== undefined) {
    const fx = inlineFileWrites(code);
    for (const t of fx.targets) add(t.path, t.op, `${prog} code`, false);
    if (fx.unknown) out.push({ path: `${UNKNOWN_CWD}/<files named by ${prog} code>`, op: 'write', by: `${prog} code that writes files it names at run time (${fx.unknown})` });
  }
  return out;
}

/** Programs targetsOf's own switch (and its find/fd and interpreter-code parts) handles. */
const HANDLED = new Set(['tee', 'cp', 'install', 'ln', 'mv', 'rsync', 'sed', 'gsed', 'perl', 'ruby', 'truncate', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'shred', 'rm', 'unlink', 'rmdir', 'dd', 'curl', 'wget', 'tar', 'gtar', 'bsdtar', '7z', '7za', 'git', 'find', 'gfind', 'bfs', 'fd', 'fdfind']);

/**
 * T441: programs known not to write the paths they are given (readers, pure utilities, interpreters and runners that
 * run a script or test file, build and package tools whose outputs are not their operands, network clients that
 * only read): no "maybe" for them. Shells and interpreters running a script are a documented limit (script-file).
 */
const KNOWN_NON_WRITERS: ReadonlySet<string> = new Set([
  ...READ_ONLY_PROGRAMS,
  ...['less', 'more', 'bat', 'batcat', 'view', 'od', 'xxd', 'hexdump', 'strings', 'base64', 'base32', 'md5', 'shasum', 'sha224sum', 'sha384sum', 'sha512sum', 'b2sum', 'cksum', 'sum', 'comm', 'join', 'paste', 'fold', 'fmt', 'pr', 'expand', 'unexpand', 'tr', 'rev', 'shuf', 'look', 'zcat', 'zless', 'zgrep', 'bzcat', 'xzcat', 'zstdcat', 'lz4cat', 'nm', 'objdump', 'readelf', 'ldd', 'size', 'otool', 'lsof', 'fuser', 'getfacl', 'lsattr', 'namei', 'whereis', 'type', 'command', 'hash', 'help', 'man', 'info', 'apropos', 'printenv', 'env', 'export', 'unset', 'set', 'shopt', 'alias', 'unalias', 'local', 'declare', 'typeset', 'readonly', 'read', 'mapfile', 'readarray', 'source', '.', 'exit', 'return', 'break', 'continue', 'shift', 'wait', 'kill', 'jobs', 'fg', 'bg', 'disown', 'trap', 'eval', 'exec', 'let', 'umask', 'ulimit', 'times', 'getopts', 'caller', 'builtin', 'enable', 'complete', 'compgen', 'pushd', 'popd', 'dirs', 'cd', 'for', 'select', 'case', 'esac', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', 'function', 'time', 'coproc', '{', '}', '!', '[[', ']]', '(('],
  ...['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'python', 'python2', 'python3', 'pypy', 'pypy3', 'node', 'nodejs', 'deno', 'bun', 'ruby', 'php', 'lua', 'luajit', 'Rscript', 'julia', 'java', 'kotlin', 'scala', 'groovy', 'dotnet', 'swift', 'elixir', 'erl', 'escript', 'ghc', 'runghc', 'stack', 'cabal', 'tclsh', 'osascript', 'pwsh'],
  ...['pytest', 'py.test', 'tox', 'nox', 'jest', 'vitest', 'mocha', 'ava', 'tap', 'karma', 'playwright', 'cypress', 'rspec', 'minitest', 'phpunit', 'pest', 'ctest', 'bats', 'unittest', 'nose2', 'hypothesis'],
  ...['npm', 'npx', 'pnpm', 'pnpx', 'yarn', 'corepack', 'pip', 'pip3', 'pipx', 'uv', 'uvx', 'poetry', 'pdm', 'hatch', 'conda', 'mamba', 'cargo', 'rustup', 'make', 'gmake', 'cmake', 'ninja', 'meson', 'bazel', 'buck', 'mvn', 'gradle', 'gradlew', 'ant', 'sbt', 'bundle', 'bundler', 'rake', 'gem', 'composer', 'mix', 'rebar3', 'nix', 'brew', 'apt', 'apt-get', 'dnf', 'yum', 'pacman', 'apk', 'just', 'task', 'turbo', 'nx', 'lerna'],
  ...['tsc', 'mypy', 'pyright', 'pylint', 'flake8', 'pyflakes', 'pycodestyle', 'pydocstyle', 'bandit', 'vulture', 'shellcheck', 'hadolint', 'yamllint', 'jsonlint', 'markdownlint', 'stylelint', 'tflint', 'golint', 'staticcheck', 'govet', 'clippy-driver', 'cppcheck', 'clang-tidy', 'semgrep', 'codespell', 'typos', 'actionlint', 'pre-commit', 'lefthook', 'commitlint'],
  ...['ssh', 'nc', 'ncat', 'telnet', 'ping', 'dig', 'nslookup', 'host', 'traceroute', 'httpie', 'http', 'https', 'xh', 'gh', 'glab', 'hub', 'docker', 'podman', 'kubectl', 'helm', 'terraform', 'aws', 'gcloud', 'az', 'heroku', 'flyctl', 'vercel', 'netlify'],
  ...['ps', 'top', 'htop', 'pgrep', 'pkill', 'killall', 'nohup', 'nice', 'renice', 'timeout', 'watch', 'xargs', 'parallel', 'sudo', 'doas', 'su', 'strace', 'ltrace', 'valgrind', 'perf', 'gdb', 'lldb', 'time', 'stdbuf', 'setsid', 'chroot', 'unshare', 'nsenter', 'flock', 'yes', 'tput', 'clear', 'reset', 'stty', 'tty', 'locale', 'uptime', 'free', 'vmstat', 'iostat', 'lscpu', 'lsblk', 'nproc', 'getconf', 'systemctl', 'journalctl', 'service', 'logger', 'notify-send', 'open', 'xdg-open', 'code', 'cursor', 'subl', 'idea'],
]);

/** T441: the words of an unknown program that may name files (not options; `--x=VALUE` values too). */
function maybePaths(words: string[]): string[] {
  const out: string[] = [];
  for (const w of words) {
    const v = /^--?[A-Za-z][\w-]*=(.+)$/.exec(w)?.[1] ?? (w.startsWith('-') ? undefined : w);
    if (v === undefined || v === '' || /^[a-z][\w+.-]*:\/\//i.test(v) || /^[\d.,:%+-]+$/.test(v)) continue;
    // a word that looks like a path or a file name (has a `/`, a dot-extension or a leading dot)
    if (/\//.test(v) || /^\.|\.[A-Za-z0-9]{1,8}$/.test(v)) out.push(v);
  }
  return out.slice(0, 64);
}

/** T348: the inline code of an interpreter command line (canonical argv), or undefined. */
function inlineCode(argv: string[]): string | undefined {
  const [p, ...a] = argv;
  if (!p || !/^(?:python\d*(?:\.\d+)?|pypy\d*|perl|ruby|node|nodejs|deno|bun|php)$/.test(p)) return undefined;
  if ((p === 'deno' || p === 'bun') && a[0] === 'eval') return a[1];
  const flag = /^python|^pypy/.test(p) ? /^-c$/ : p === 'php' ? /^-r$/ : /^(?:-e|-E|--eval|-p|--print)$/;
  const k = a.findIndex((x) => flag.test(x));
  return k >= 0 ? a[k + 1] : undefined;
}

/** T348: file-changing calls of Python, Perl, Ruby, Node, Deno, Bun and PHP (name, then `(` or a Perl bare call). */
const FILE_CALL = /(\bPath\s*\(\s*(?<recv>[^()]*?)\s*\)\s*)?(?<name>\bos\.(?:remove|unlink|rmdir|removedirs|rename|renames|replace|truncate|chmod|chown|lchown|mkdir|makedirs|symlink|link|utime|open)|\bshutil\.(?:rmtree|move|copy\w*)|\.(?:unlink|rmdir|touch|mkdir|rename|replace|chmod|symlink_to|hardlink_to|write_text|write_bytes)|\bopen|\bfopen|\bfile_put_contents|\bFile\.(?:write|delete|unlink|rename|truncate|chmod|symlink|link|open)|\bFileUtils\.\w+|\bDir\.(?:mkdir|rmdir|delete|unlink)|\bfs(?:\.promises)?\.(?:writeFile\w*|appendFile\w*|unlink\w*|rm\w*|rename\w*|copyFile\w*|cp\w*|mkdir\w*|truncate\w*|chmod\w*|chown\w*|symlink\w*|link\w*|createWriteStream|utimes\w*)|\b(?:writeFileSync|appendFileSync|unlinkSync|rmSync|rmdirSync|renameSync|copyFileSync|mkdirSync|truncateSync)|\bDeno\.(?:writeTextFile|writeFile|remove|rename|mkdir|truncate|chmod|symlink|copyFile)|\bBun\.write|(?<![.\w$])(?:unlink|rmdir|rename|truncate|chmod|chown|mkdir|symlink|link|utime))\b\s*(?<paren>\(?)/g;

/** Split a call's argument text at top-level commas (quotes and brackets respected). */
function splitArgs(text: string): string[] {
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  let q: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (q) {
      cur += ch;
      if (ch === '\\') cur += text[++i] ?? '';
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') q = ch;
    else if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    else if (ch === ',' && depth === 0) {
      out.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

/** The value of a plain string literal (`'x'`, `"x"`, `r'x'`, a template without `${`), or undefined. */
function literal(piece: string | undefined): string | undefined {
  const m = /^(?:[rRbBuU]{0,2})(["'`])((?:[^\\]|\\.)*?)\1$/s.exec((piece ?? '').trim());
  if (!m || (m[1] === '`' && m[2]!.includes('${'))) return undefined;
  return m[2]!.replace(/\\(["'\\`])/g, '$1');
}

/** T348: what inline interpreter code writes or deletes: literal targets, and why others are unknown. */
export function inlineFileWrites(code: string): { targets: { path: string; op: ShellWrite['op'] }[]; unknown?: string } {
  const targets: { path: string; op: ShellWrite['op'] }[] = [];
  let unknown: string | undefined;
  const need = (piece: string | undefined, op: ShellWrite['op'], what: string) => {
    const v = literal(piece);
    if (v !== undefined) {
      if (v.trim()) targets.push({ path: v, op });
    } else unknown ??= what;
  };
  for (const m of code.matchAll(FILE_CALL)) {
    const name = m.groups!.name!;
    const at = m.index! + m[0].length;
    // the argument text: up to the matching `)` (or, for a Perl call without parentheses, the end of the statement)
    let text = '';
    if (m.groups!.paren) {
      let depth = 1;
      let q: string | null = null;
      let j = at;
      for (; j < code.length && depth > 0; j++) {
        const ch = code[j]!;
        if (q) {
          if (ch === '\\') j++;
          else if (ch === q) q = null;
        } else if (ch === '"' || ch === "'" || ch === '`') q = ch;
        else if (ch === '(') depth++;
        else if (ch === ')') depth--;
      }
      text = code.slice(at, depth > 0 ? j : j - 1);
    } else {
      if (!/^(?:unlink|rmdir|rename|truncate|chmod|chown|mkdir|symlink|link|utime|open)$/.test(name)) continue;
      text = code.slice(at).split(/[;\n]|\bor\b|\|\|/)[0]!;
    }
    const args = splitArgs(text);
    const base = name.replace(/^.*[.]/, '');
    if (name.startsWith('.')) {
      // a method: only a path object's (`Path('x').unlink()`); `.replace`/`.rename` on anything else is a string method
      const recv = m.groups!.recv;
      if (recv === undefined) {
        if (/^(?:unlink|rmdir|touch|mkdir|write_text|write_bytes|symlink_to|hardlink_to|chmod)$/.test(base)) unknown ??= `${name}() on a path computed at run time`;
        continue;
      }
      need(recv, /^(?:unlink|rmdir)$/.test(base) ? 'remove' : 'write', `${name}() on a path computed at run time`);
      if (/^(?:rename|replace)$/.test(base)) need(args[0], 'write', `${name}() to a path computed at run time`);
      continue;
    }
    if (/^(?:open|fopen|File\.open|os\.open)$/.test(name)) {
      if (name === 'os.open') {
        if (/O_(?:WRONLY|RDWR|CREAT|TRUNC|APPEND)/.test(text)) need(args[0], 'write', 'os.open of a path computed at run time');
        continue;
      }
      // Perl: open(FH, '>x') or open(FH, '>', 'x'); Python / PHP / Ruby: open(path, mode)
      const k = args.findIndex((x) => /^['"]\s*(?:\+?[<>]|>>|\|)/.test(x));
      if (k >= 0) {
        const mode = literal(args[k]) ?? '';
        if (!/^\s*(?:\+?>|>>|\+<)/.test(mode)) continue;
        const rest = mode.replace(/^\s*(?:\+?>>?|\+<)\s*/, '');
        if (rest) targets.push({ path: rest, op: 'write' });
        else need(args[k + 1], 'write', 'Perl open of a path computed at run time');
        continue;
      }
      const modeArg = args.find((x) => /^mode\s*=/.test(x))?.replace(/^mode\s*=\s*/, '') ?? args[1];
      const mode = literal(modeArg);
      if (modeArg === undefined || (mode !== undefined && !/[wax+]/.test(mode))) continue; // a read
      if (mode === undefined) unknown ??= `${name}() with a mode computed at run time`;
      need(args[0], 'write', `${name}() of a path computed at run time`);
      continue;
    }
    if (/symlink|(?:^|\.)link$|hardlink/.test(name)) {
      need(args[args.length - 1], 'write', `${name}() to a path computed at run time`);
      continue;
    }
    if (/(?:^|[.])(?:rename\w*|renames|replace|move)$/.test(name)) {
      need(args[0], 'remove', `${name}() of a path computed at run time`);
      need(args[1], 'write', `${name}() to a path computed at run time`);
      continue;
    }
    if (/copy|\.cp\w*$/.test(name)) {
      need(args[1], 'write', `${name}() to a path computed at run time`);
      continue;
    }
    const all = (op: ShellWrite['op']) => {
      const lits = args.filter((x) => literal(x) !== undefined);
      if (!lits.length) unknown ??= `${name}() of a path computed at run time`;
      for (const x of lits) need(x, op, '');
    };
    if (/unlink|remove|rmdir|rmtree|\.rm\w*$|delete|^rmSync$/.test(name)) all('remove');
    else if (/^(?:chmod|chown|utime)$/.test(name) || /^FileUtils\./.test(name)) all('write'); // Perl chmod(MODE, FILES…), FileUtils.x(paths…)
    else need(args[0], 'write', `${name}() of a path computed at run time`);
  }
  return { targets, ...(unknown ? { unknown } : {}) };
}

/** T345: the names a glob operand expands to in `cwd` (its last segment; directories as written), or the word itself. */
function globNames(cwd: string, w: string): string[] {
  if (!/[*?[]/.test(w)) return [w];
  // each segment in turn (`t*s/a.test.ts`, `*/sub/*.ts`): directories as written, glob segments matched against
  // what exists (round 2: a glob in a directory part used to be taken literally)
  const segs = w.split('/');
  let partial: string[] = [w.startsWith('/') ? '/' : ''];
  for (const [k, seg] of segs.entries()) {
    if (k === 0 && seg === '') continue;
    const next: string[] = [];
    for (const pre of partial) {
      if (!/[*?[]/.test(seg)) {
        next.push(pre ? path.join(pre, seg) : seg);
        continue;
      }
      try {
        const m = picomatch(seg, { dot: seg.startsWith('.') });
        for (const n of fs.readdirSync(path.resolve(cwd, expandHome(pre || '.')))) if (m(n)) next.push(pre ? path.join(pre, n) : n);
      } catch {
        /* not a directory */
      }
    }
    partial = next.slice(0, 500);
    if (!partial.length) return [w];
  }
  return partial.length ? partial : [w];
}

/** T352: the file name a download of `url` is saved under (the last path segment; index.html when there is none). */
function urlFileName(url: string): string {
  const p = url.replace(/^[a-z][\w+.-]*:\/\/[^/]*/i, '').replace(/[?#].*$/, '');
  return path.posix.basename(p.replace(/\/+$/, '')) && !p.endsWith('/') ? path.posix.basename(p) : 'index.html';
}

/** `--git-dir DIR` among git's global options (canonical form: value in the next word), resolved. */
function globalGitDir(globals: string[], cwd: string): string | undefined {
  const k = globals.indexOf('--git-dir');
  return k >= 0 && globals[k + 1] ? path.resolve(cwd, expandHome(globals[k + 1]!)) : undefined;
}

/** The git directory for `dir`: the nearest `.git` above it (a gitfile's `gitdir:` followed), or undefined. */
function findGitDir(dir: string): string | undefined {
  for (let d = dir; ; d = path.dirname(d)) {
    const g = path.join(d, '.git');
    try {
      const st = fs.statSync(g);
      if (st.isDirectory()) return g;
      const m = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(g, 'utf8'));
      return m ? path.resolve(d, m[1]!.trim()) : g;
    } catch {
      /* not here */
    }
    if (path.dirname(d) === d) return undefined;
  }
}

/**
 * T342: the file `git config ARGS` writes outside the repository's own config (--global, --system, --file F), or
 * undefined when it only reads (`--get*`, `--list`, `-l`, a key with no
 * value, `git config get/list`).
 */
function gitConfigTarget(args: string[], cwd: string, gitDir: string | undefined): string | undefined {
  const words: string[] = [];
  let file: string | undefined;
  let scope: 'local' | 'global' | 'system' | 'worktree' = 'local';
  let writeOp = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (/^(?:--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|--list|-l)$/.test(a)) return undefined;
    if (a === '-f' || a === '--file') file = args[++k];
    else if (a === '--blob') return undefined;
    else if (a === '--global') scope = 'global';
    else if (a === '--system') scope = 'system';
    else if (a === '--worktree') scope = 'worktree';
    else if (/^(?:--unset|--unset-all|--add|--replace-all|--rename-section|--remove-section|-e|--edit)$/.test(a)) writeOp = true;
    else if (a === '--type' || a === '--default' || a === '--comment' || a === '--value') k++;
    else if (!a.startsWith('-')) words.push(a);
  }
  // git ≥ 2.46 subcommands
  if (words[0] === 'get' || words[0] === 'list') return undefined;
  if (/^(?:set|unset|rename-section|remove-section|edit)$/.test(words[0] ?? '')) writeOp = true;
  if (!writeOp && words.length < 2) return undefined;
  // the repository's own config is not reported: identity and tracking edits (`git config user.name x`) are kept by
  // design (permissions/gitConfigAdopt.ts), a key that runs a program is analysed as that program or unknown
  // (approver/normalize.ts gitCommandSettings), and the adoption guard restores such keys after the command
  const own = (f: string) => {
    const g = gitDir ?? findGitDir(cwd);
    return !!g && (f === path.join(g, 'config') || f === path.join(g, 'config.worktree'));
  };
  if (file !== undefined) {
    const f = path.resolve(cwd, expandHome(file));
    return own(f) ? undefined : f;
  }
  if (scope === 'global') return path.join(os.homedir(), '.gitconfig');
  if (scope === 'system') return '/etc/gitconfig';
  return undefined;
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
  // T363 (fuzz): a start path computed at run time (`find $(echo .github) -delete`) is only known when it runs
  return starts.flatMap((s) => braceExpand(s)).map((s) => (computedTarget(expandHome(s)) ? { path: `${UNKNOWN_CWD}/${s}`, op, by } : { path: path.resolve(cwd, expandHome(s)), op, by, ...(filtered && tests.length ? { select: { tests, start: s } } : {}) }));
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
  if (viaParallel && sep >= 0) return c.argv.slice(sep + 1).filter((a) => !/^:::/.test(a)).flatMap((a) => braceExpand(a)).map(at);
  const piped = prev && (prev.sep === '|' || prev.sep === '|&');
  const fromFile = c.redirs.some((r) => /^\d*<(?!<)/.test(r.op)) || (c.head ?? []).some((a) => /^(?:-a|--arg-file)/.test(a));
  const p = piped ? prev!.argv[0] : undefined;
  if (piped && (p === 'echo' || p === 'printf') && !fromFile) return prev!.argv.slice(1).filter((a) => !/^-[neE]+$/.test(a)).flatMap((a) => a.split(/\s+/)).filter(Boolean).flatMap((a) => braceExpand(a)).map(at);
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
  return walkLine(command, cwd, depth).writes;
}

/** T440: where the shell is after `command` (started in `cwd`): its possible directories, and whether that is unknown. */
interface EndState {
  dirs: string[];
  unknown: boolean;
}

/** T447: `shopt -s nullglob` is set on the line being analysed (or the line whose code this is). */
let NULLGLOB = false;

function walkLine(command: string, cwd: string, depth = 0): { writes: ShellWrite[]; end: EndState } {
  const outer = NULLGLOB;
  NULLGLOB = outer || /\bnullglob\b/.test(command);
  try {
    return walkLineIn(command, cwd, depth);
  } finally {
    NULLGLOB = outer;
  }
}

function walkLineIn(command: string, cwd: string, depth: number): { writes: ShellWrite[]; end: EndState } {
  const n = normalizeCommand(command);
  const out: ShellWrite[] = [];
  let dir = cwd;
  let unknown = false;
  // T347 (fuzz): directories the shell may also be in, because a `cd` to a directory that does not exist (yet) fails
  // and the line goes on where it was (`cd nope; rm x`, `pushd nope || rm x`); `pendingAlt` waits for the end of an
  // `&&` chain (`cd nope && rm x` only runs rm when the cd worked)
  let alt: string[] = [];
  let pendingAlt: string[] = [];
  // every directory the line visits (code that runs later, such as a trap, may run in any of them)
  const seen = new Set<string>([cwd]);
  let everUnknown = false;
  // T126: pushd/popd keep a directory stack (an entry is null when that directory was unknown)
  let stack: (string | null)[] = [];
  let stackKnown = true;
  // T347/T440: the state before each command, so a subshell's end can go back to it (scopeActions)
  type State = { dir: string; unknown: boolean; alt: string[]; pendingAlt: string[]; stack: (string | null)[]; stackKnown: boolean };
  const snaps: State[] = [];
  const snap = (): State => ({ dir, unknown, alt: [...alt], pendingAlt: [...pendingAlt], stack: [...stack], stackKnown });
  const scopes = scopeActions(n, command);
  const applyScopes = (i: number) => {
    for (const a of scopes[i] ?? []) {
      const st = snaps[a.to];
      if (!st) continue;
      if (a.kind === 'restore') ({ dir, unknown, stack, stackKnown } = { ...st, stack: [...st.stack] }), (alt = [...st.alt]), (pendingAlt = [...st.pendingAlt]);
      else {
        // `shopt -s lastpipe`: the last element of a pipeline may run in this shell, or not
        alt = [...new Set([...alt, ...pendingAlt, st.dir, ...st.alt, ...st.pendingAlt].filter((d) => d !== dir))];
        pendingAlt = [];
        unknown ||= st.unknown;
        stackKnown &&= st.stackKnown && st.stack.length === stack.length;
      }
    }
  };
  const flushAlt = () => {
    alt = [...new Set([...alt, ...pendingAlt])];
    pendingAlt = [];
  };
  const moveTo = (args: string[]) => {
    const to = cdTarget(dir, args);
    if (to === null) unknown = true;
    else {
      const before = dir;
      dir = to;
      alt = alt.map((a) => cdTarget(a, args)).filter((a): a is string => a !== null);
      // a cd to a directory that does not exist fails: the shell stays where it was
      if (!isDir(to)) pendingAlt.push(before);
      // an absolute cd re-anchors a directory that was unknown; a relative one after an unknown stays unknown
      if (args.some((x) => path.isAbsolute(x) || x === '~' || x.startsWith('~/')) || !args.filter((x) => !x.startsWith('-')).length) unknown = false;
    }
  };
  const dirsNow = () => [...new Set([dir, ...alt])].slice(0, 4);
  const innerAt = (code: string, dirs: string[], unk: boolean) => {
    if (depth >= 4) {
      out.push({ path: `${UNKNOWN_CWD}/<code nested too deep>`, op: 'write', by: 'code nested more than 4 levels deep' });
      return;
    }
    for (const d of dirs) out.push(...shellWriteTargets(code, d, depth + 1));
    if (unk) out.push(...shellWriteTargets(code, UNKNOWN_CWD, depth + 1).filter((w) => w.path.startsWith(UNKNOWN_CWD)));
  };
  const late: string[] = [];
  // round 4: code only known at run time (a computed program, a shell fed by a pipe, an alias …) writes who knows what
  if (n.dynamic.length) out.push({ path: `${UNKNOWN_CWD}/<code computed at run time>`, op: 'write', by: `code only known at run time (${n.dynamic[0]})` });
  // round 4: with CDPATH set (inline or exported, or inherited) or cdable_vars on, a relative `cd x` can go anywhere
  const cdAnywhere = !!process.env.CDPATH || /(?:^|[\s;&|(])(?:(?:export|declare|typeset|local|readonly)\s+(?:-\w+\s+)*)?CDPATH=/.test(command) || /\bshopt\s+(?:-\w+\s+)*-s\s+(?:\w+\s+)*cdable_vars\b/.test(command);
  for (const [ci, c] of n.commands.entries()) {
    const prev = n.commands[ci - 1];
    // T347/T440: a subshell that ended before this command (`( … )`, a pipeline element, an asynchronous list, a
    // coproc, a function body): back to the state before it. Its own cd moved the rest of it, and nothing after it
    // (`cd tests && touch z &` writes tests/z; `cd x && y & z` runs z where the line was)
    applyScopes(ci);
    snaps[ci] = snap();
    // the end of an `&&` chain: a failed cd's old directory is possible again
    if (prev && prev.sep !== '&&' && pendingAlt.length) flushAlt();
    const prog = c.argv[0];
    if ((prog === 'cd' || prog === 'pushd') && cdAnywhere && c.argv.slice(1).some((x) => !x.startsWith('-') && !path.isAbsolute(x) && !/^(?:\.\.?(?:\/|$)|~)/.test(x))) {
      unknown = everUnknown = true;
      if (prog === 'pushd') stackKnown = false;
      continue;
    }
    // T347: a cd after `||` may not run (`ls || cd x; rm y`, `ls || cd x && rm y` run rm where the line was), one after
    // `&&` may not run either, and then the commands after the end of that chain run where the line was
    const conditional = (before: string) => {
      if (prev?.sep === '||') alt = [...new Set([...alt, before])];
      else if (prev?.sep === '&&') pendingAlt.push(before);
    };
    if (prog === 'cd') {
      const before = dir;
      moveTo(c.argv.slice(1));
      conditional(before);
      everUnknown ||= unknown;
      seen.add(dir);
      if (c.sep !== '&&') flushAlt();
      continue;
    }
    if (prog === 'pushd') {
      const args = c.argv.slice(1);
      // `pushd` alone swaps the top two entries, `pushd +N` / `-N` rotates the stack and `pushd -n` (round 3) changes
      // the stack but not the directory: none is modelled, so the directory and the stack become unknown
      if (!args.length || args.some((x) => /^[+-]/.test(x))) {
        unknown = everUnknown = true;
        stackKnown = false;
      } else {
        stack.push(unknown ? null : dir);
        const before = dir;
        moveTo(args);
        conditional(before);
        everUnknown ||= unknown;
        seen.add(dir);
        if (c.sep !== '&&') flushAlt();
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
        unknown = everUnknown = true;
        stackKnown = false;
      } else {
        dir = back;
        unknown = false;
        seen.add(dir);
      }
      continue;
    }
    for (const d of dirsNow()) out.push(...targetsOf(c, d), ...xargsWrites(c, prev, d));
    // after a `cd` we cannot follow the relative targets also land under an unknown directory: policy asks for those
    if (unknown) out.push(...[...targetsOf(c, UNKNOWN_CWD), ...xargsWrites(c, prev, UNKNOWN_CWD)].filter((w) => w.path.startsWith(UNKNOWN_CWD)));
    // T341 (fuzz): the code this command runs (`sh -c`, `eval`, `$(…)`, find -exec, a called function) runs where the
    // command runs, not where the line ends; a trap's code runs later (at exit), so in any directory the line visits
    if (c.inner?.length) {
      if (prog === 'trap') late.push(...c.inner);
      else {
        // T353 (fuzz): git runs a `!` alias (and other commands its settings name) at the top of the work tree
        const dirs = dirsNow();
        if (prog === 'git') for (const d of [...dirs]) {
          const g = findGitDir(d);
          if (g && path.basename(g) === '.git') dirs.push(path.dirname(g));
        }
        for (const code of c.inner) innerAt(code, [...new Set(dirs)], unknown);
      }
    }
    // T440: code this command runs in this shell (eval, source of a here-string, a call of a line-defined function)
    // moves the commands after it when it changes directory
    const here = [...(c.here ?? []), ...(c.call !== undefined ? [c.call] : [])].filter((x) => CD_WORD.test(x));
    if (here.length && depth < 4) {
      const ends = dirsNow().map((d) => {
        let st: EndState = { dirs: [d], unknown };
        for (const code of here) {
          const r = st.dirs.map((x) => walkLine(code, x, depth + 1).end);
          st = { dirs: [...new Set(r.flatMap((e) => e.dirs))], unknown: st.unknown || r.some((e) => e.unknown) };
        }
        return st;
      });
      const to = [...new Set(ends.flatMap((e) => e.dirs))];
      // eval and source run exactly that code; a function call (its body inlined) may also leave the shell where it was
      const before = c.call !== undefined ? dirsNow() : [];
      const all = [...new Set([...to, ...before])];
      if (all.length) {
        dir = all[0]!;
        alt = all.slice(1);
        for (const d of all) seen.add(d);
      }
      if (ends.some((e) => e.unknown)) unknown = everUnknown = true;
      stackKnown = false;
    } else if (here.length) unknown = everUnknown = true;
  }
  // after the last command: a subshell that ends there (`cd x &`) leaves the shell where it was
  applyScopes(n.commands.length);
  const endState: EndState = { dirs: dirsNow(), unknown: unknown || everUnknownAtEnd(n) };
  // code not tied to one command (and trap code): every directory the line visited
  const tied = new Set(n.commands.flatMap((c) => (c.argv[0] === 'trap' ? [] : c.inner ?? [])));
  const rest = [...new Set([...late, ...[...n.shell, ...n.subst, ...n.execs].filter((x) => !tied.has(x))])];
  const all = [...new Set([...seen, dir, ...alt])].slice(0, 6);
  for (const code of rest) innerAt(code, all, everUnknown || unknown);
  return { writes: out, end: endState };
}

/** A word that changes the shell's directory (cd, pushd, popd), for code run in this shell. */
const CD_WORD = /(?:^|[\s;&|(){}`'"\\])(?:cd|pushd|popd)(?=$|[\s;&|()'"])/;
/** The end directory of a line is unknown when its code is only known at run time. */
const everUnknownAtEnd = (n: { dynamic: string[] }) => n.dynamic.length > 0;
