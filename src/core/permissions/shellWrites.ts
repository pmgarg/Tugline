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
import { BRACE_CAP, braceExpand, braceWords, execArgvs, FD_PROGRAMS, FIND_PROGRAMS, GIT_GLOBAL_VALUE, gitSubcommandIndex, maskStrings, normalizeCommand, progName, scopeActions, type SimpleCommand } from '../approver/normalize.js';
import { hasGlob, segmentMatcher } from './bashGlob.js';
import { sedEffects } from '../approver/sedScript.js';
import { patternByFlag, READ_ONLY_PROGRAMS, SEARCH_VALUE_FLAGS } from '../approver/readers.js';
import { genericOutputs, NAMED_WRITERS, namedWrites } from './shellWriters.js';
import { WRAPPER_NAMES } from '../approver/wrappers.js';
import { canonLongOptions, parseGitArgs } from '../approver/optionGrammar.js';
import { gitProgramOptions, parseGitGlobal } from '../approver/gitConfigKeys.js';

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
  /**
   * T441 round 3 (verify-fn3): for a 'some' write of a formatter on a directory: it only changes files with these
   * extensions (any when unset) and never under these directory names (VCS stores …). The policy checks the protected
   * files under the path that pass this.
   */
  under?: { exts?: string[]; skip: string[] };
  /**
   * Round 3 (yolo sandbox rule): the line runs code only known at run time (a computed program, code that starts a
   * process, a shell fed by a pipe, an option the grammar cannot place, nesting too deep), not just an unknown target:
   * an OS sandbox does not make that safe (it may run `git push`), so it keeps asking.
   */
  unknownProgram?: true;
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
  // T363 final review: `~+` is $PWD (the directory the command runs in, which every caller resolves against: `.`),
  // `~-` is $OLDPWD and `~N` / `~+N` / `~-N` name the directory stack: only known at run time
  if (/^~[+-](?=\/|$)/.test(p)) return p[1] === '+' ? `.${p.slice(2)}` : `\${OLDPWD}${p.slice(2)}`;
  if (/^~[+-]?\d+(?=\/|$)/.test(p)) return p.replace(/^~[+-]?\d+/, '${DIRSTACK}');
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
  // T472 (round 3 campaign): bash expands a glob before the program sees it, also in an option's value: a pattern that
  // matches several files becomes several words and moves the words after it (`mv -t tests/*.ts notes.txt` moves
  // tests/b.test.ts into tests/a.test.ts): the targets of the words as bash passes them, and as written
  if (!globbed) {
    const isGlob = (w: string) => /[*?[]/.test(w) && !c.quotedGlob?.includes(w) && !/[\s{}$`]/.test(w);
    const words = c.argv.slice(1).map((w) => (isGlob(w) ? globNames(cwd, w) : [w]));
    if (words.some((g, k) => g.length !== 1 || g[0] !== c.argv[k + 1])) {
      const both = [...targetsOf({ ...c, argv: [c.argv[0]!, ...words.flat()] }, cwd, braced, true), ...targetsOf(c, cwd, braced, true)];
      const seen = new Set<string>();
      return both.filter((w) => {
        const k = `${w.op}\0${w.path}\0${w.by}\0${JSON.stringify(w.select ?? null)}\0${JSON.stringify(w.under ?? null)}`;
        return !seen.has(k) && (seen.add(k), true);
      });
    }
  }
  // T345: bash brace-expands the words before the program sees them (`mv x {a,b}` moves x and a into b): the targets
  // of the expanded words, and (for sh, which does not expand) of the words as written
  // (final review: also a sequence of one word, `t{e..e}sts` is `tests`)
  if (!braced && c.argv.slice(1).some((a) => { const b = braceExpand(a); return b.length !== 1 || b[0] !== a; })) {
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
    // T345/T357 round 3: exact up to the cap, else a target only known at run time (never a truncated list)
    const exact = p ? braceWords(p) : [];
    if (p && exact === null) {
      out.push({ path: `${UNKNOWN_CWD}/<brace expansion of more than ${BRACE_CAP} words: ${p.slice(0, 80)}>`, op, by });
      return;
    }
    const forms = exact ?? [];
    const expands = forms.length > 1 || (forms.length === 1 && forms[0] !== p);
    if (p && (expands || (!shellWord && /[*?[]/.test(p))) && !computedTarget(p)) out.push({ path: path.resolve(cwd, expandHome(p)), op, by });
    if (expands) return forms.forEach((f) => add(f, op, by));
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
  // T340 round 3: files the wrappers themselves write (`time -o F`, `strace -o F`, `xvfb-run -e F`, flock's lock file)
  // (flock only creates its lock file: an existing one is opened, not changed)
  for (const x of c.wrapperWrites ?? []) if (!(/^flock/.test(x.by) && !computedTarget(x.path) && fs.existsSync(path.resolve(cwd, expandHome(x.path))))) add(x.path, 'write', x.by, false);
  const [prog, ...args0] = c.argv;
  if (!prog) return out;
  // final review (T352/T356 class): getopt_long tools take a unique prefix of a long option (`curl --dump-h F`,
  // `wget --output-doc=F`, `sed --in-pl`, `chmod --rec`): every long option in its full spelling (optionGrammar.ts),
  // on the canonical words and on the words as written; an option the tool's table does not know (or a prefix of
  // several) leaves the targets of a writer unknown
  const canon = canonLongOptions(prog, args0);
  const args = canon.words;
  const rawArgv = c.rawArgv?.length ? [c.rawArgv[0]!, ...canonLongOptions(prog, c.rawArgv.slice(1)).words] : c.rawArgv;
  if (canon.problems.length && (HANDLED.has(prog) || NAMED_WRITERS.has(prog))) out.push({ path: `${UNKNOWN_CWD}/<${prog} option this check cannot place>`, op: 'write', by: canon.problems[0]! });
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
      if (prog !== 'perl' && prog !== 'ruby') {
        const fx = sedEffects(args);
        for (const f of fx.writes) add(f, 'write', 'sed w');
        // final review (T348/T473): GNU sed's `e` command / `s///e` run a shell command, a script read from a file may:
        // an unknown PROGRAM (no sandbox makes `git push` safe)
        if (fx.exec) out.push({ path: `${UNKNOWN_CWD}/<what sed runs>`, op: 'write', by: `sed: ${fx.exec}`, unknownProgram: true });
      }
      // T356 round 3: each short group read with the program's own grammar (`-Ei.bak`, `-ni~`, `-ie` (suffix e), perl
      // `-lpi`, `-0pi`, `-lpi.bak`), on the words as written
      const groups = (rawArgv?.slice(1) ?? args).map((a) => inPlaceGroup(prog, a));
      if (!groups.some((g) => g?.inPlace) && !args.some((a) => a === '--in-place' || a.startsWith('--in-place'))) break;
      const valueOpts = prog === 'sed' ? ['-e', '--expression', '-f', '--file', '-l', '--line-length'] : ['-e', '-E', '-I', '-M', '-m', '-x', '-l', '-C', '-r'];
      let pos = positionals(args, valueOpts);
      const scriptGiven = args.some((a) => (prog === 'sed' ? ['-e', '--expression', '-f', '--file'] : ['-e', '-E']).includes(a));
      if (!scriptGiven) pos = pos.slice(1);
      for (const p of pos) add(p, 'write', `${prog} -i`);
      // T356 (fuzz): `-iSUFFIX` / `--in-place=SUFFIX` also writes a backup: FILE+SUFFIX, or SUFFIX with `*` replaced by
      // the file's name (which may put it in another directory)
      const suffix = [...groups.map((g) => g?.suffix), ...(rawArgv?.slice(1) ?? args).map((a) => /^--in-place=(.+)$/.exec(a)?.[1])].find((x) => x !== undefined && x !== '');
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
      // T354 round 3: -R / --recursive changes every file under each operand (the workspace, a directory holding it, or
      // one holding protected files: as `find … -exec chmod` is)
      for (const p of positionals(args, ['--reference', '--from']).slice(args.some((a) => a.startsWith('--reference')) ? 0 : 1)) add(p, args.some((a) => a === '-R' || a === '--recursive') ? 'tree' : 'write', args.some((a) => a === '-R' || a === '--recursive') ? `${prog} -R` : prog);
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
      // T352 final review: a config file (`-K F`, `--config F`) holds options curl reads at run time (`output = "F"`)
      if (args.some((a) => a === '-K' || a === '--config')) out.push({ path: `${UNKNOWN_CWD}/<files named in a curl config file>`, op: 'write', by: 'curl -K (options read from a file at run time)' });
      // T441: every -o (one per URL), inside --output-dir when one is given
      const outDir = optValue(args, ['--output-dir']);
      for (let k = 0; k < args.length - 1; k++) if (args[k] === '-o' || args[k] === '--output') add(outDir !== undefined && !path.isAbsolute(expandHome(args[k + 1]!)) ? path.join(outDir, args[k + 1]!) : args[k + 1], 'write', 'curl -o');
      // T352 round 3: every other option that names a file curl writes (headers, cookie jar, traces, its stderr, the
      // ETag, HSTS and Alt-Svc caches, the --libcurl source), and `-w '%output{F}'`
      for (let k = 0; k < args.length - 1; k++) {
        const a = args[k]!;
        if (/^(?:-D|--dump-header|-c|--cookie-jar|--trace|--trace-ascii|--stderr|--etag-save|--hsts|--alt-svc|--libcurl|--trace-config-file)$/.test(a)) add(args[k + 1], 'write', `curl ${a}`);
        else if (a === '-w' || a === '--write-out') for (const m of args[k + 1]!.matchAll(/%output\{(?:>>)?([^}]*)\}/g)) add(m[1], 'write', 'curl -w %output');
      }
      if (outDir !== undefined) add(outDir, 'write', 'curl --output-dir');
      // T352 (contain round): an upload (-T / --upload-file) to a file:// URL writes that local file (a URL ending in
      // `/` gets the uploaded file's name); a file URL with a host other than localhost is unknown
      const up = optValue(args, ['-T', '--upload-file']);
      if (up !== undefined) {
        for (const u of args.filter((a) => /^file:/i.test(a))) {
          const m = /^file:\/\/(localhost)?(\/[\s\S]*)$/i.exec(u);
          if (!m) out.push({ path: `${UNKNOWN_CWD}/<file URL ${u}>`, op: 'write', by: 'curl -T to a file: URL' });
          else add(m[2]!.endsWith('/') ? `${m[2]}${path.basename(up)}` : m[2]!.replace(/^\/{2,}/, '/'), 'write', 'curl -T to a file: URL');
        }
      }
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
      // T352 final review: `-e CMD` / `--execute CMD` run .wgetrc commands (`output_document = F`, `dir_prefix = D`) and
      // `--config F` reads them from a file: the files they name are only known at run time
      if (args.some((a) => a === '-e' || a === '--execute' || a === '--config')) out.push({ path: `${UNKNOWN_CWD}/<files named by wget -e / --config>`, op: 'write', by: 'wget -e / --config (settings read at run time)' });
      const o = optValue(args, ['-O', '--output-document']);
      const dir = optValue(args, ['-P', '--directory-prefix']);
      add(o, 'write', 'wget -O');
      add(dir, 'write', 'wget -P');
      // T352 round 3: its log (-o / -a), cookies, WARC and HSTS files
      for (let k = 0; k < args.length - 1; k++) if (/^(?:-o|--output-file|-a|--append-output|--save-cookies|--rejected-log|--hsts-file)$/.test(args[k]!)) add(args[k + 1], 'write', `wget ${args[k]}`);
      for (let k = 0; k < args.length - 1; k++) if (args[k] === '--warc-file') add(`${args[k + 1]}.warc.gz`, 'write', 'wget --warc-file');
      // T352 (fuzz): without -O, wget saves each URL under its file name (in -P DIR, else the cwd); a name chosen by the
      // server (--content-disposition, -r, -i) is only known at run time
      if (o === undefined) {
        // (T352 contain round: -p / --page-requisites save the names the page links to)
        if (args.some((a) => /^(?:--content-disposition|--trust-server-names|-r|--recursive|-m|--mirror|-i|--input-file|-x|--force-directories|-nH|-B|--base|-p|--page-requisites|-E|--adjust-extension|--html-extension)$/.test(a))) out.push({ path: `${UNKNOWN_CWD}/<names chosen by wget>`, op: 'write', by: 'wget' });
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
      // T501: git's global options by git.c's grammar (the canonical form: `--opt=value` is two words), so
      // `--attr-source X`, `--config-env X`, `--super-prefix X`, `--exec-path=X` do not hide the subcommand
      let gcwd = cwd;
      const i = gitSubcommandIndex(args);
      for (let k = 0; k < i; k++) {
        if (args[k] === '-C' && args[k + 1]) gcwd = path.resolve(gcwd, args[k + 1]!);
        if (GIT_GLOBAL_VALUE.has(args[k]!)) k++;
      }
      const sub = args[i];
      const rest = args.slice(i + 1);
      const dd = rest.indexOf('--');
      // T342 (fuzz): `git config --global KEY VALUE` writes ~/.gitconfig, `--file F` F, `--system` /etc/gitconfig (and
      // --unset, --add, -e … too); the repository's own config is the adoption guard's (see gitConfigTarget)
      if (sub === 'config') {
        // T479 (round 3 campaign): git config's own options as written (the canonical split of `-fpackage.json` used
        // git's GLOBAL value letters: -f -p -a -c kage.json), `--opt=value` split
        const raw = c.rawArgv ?? c.argv;
        const ci = parseGitGlobal(raw).subs.find((k) => raw[k] === 'config') ?? -1;
        const own = ci >= 0 ? raw.slice(ci + 1).flatMap((a) => (/^--[\w-]+=/.test(a) ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a])) : rest;
        for (const t of gitConfigTarget(own, gcwd, globalGitDir(args.slice(0, i), cwd), c.env)) add(t, 'write', 'git config');
      }
      // round 4: git clone URL DIR writes DIR
      if (sub === 'clone') {
        // T501: the operands by git's parse-options grammar over clone's full option list, on the words as written
        // (`--dep 1`, `-b main`, `-qb main` take a value); an option it cannot place counts every word as an operand
        const raw = c.rawArgv ?? c.argv;
        const ci = parseGitGlobal(raw).subs.find((k) => raw[k] === 'clone') ?? -1;
        const parsed = ci >= 0 ? parseGitArgs('clone', raw.slice(ci + 1)) : undefined;
        const pos = parsed && !parsed.problems.length ? parsed.operands : positionals(rest, ['-b', '--branch', '-o', '--origin', '--depth', '-c', '--config', '--reference', '--separate-git-dir', '-u', '--upload-pack', '--template', '--filter', '-j', '--jobs', '--shallow-since', '--shallow-exclude']);
        // (an unplaceable option: every later word may be the directory)
        if (parsed?.problems.length) for (const w of raw.slice(ci + 1).filter((x) => !x.startsWith('-')).slice(1)) if (w !== pos[1]) out.push({ path: computedTarget(expandHome(w)) ? `${UNKNOWN_CWD}/${w}` : path.resolve(gcwd, expandHome(w)), op: 'write', by: 'git clone' });
        if (pos[1]) out.push(...(computedTarget(expandHome(pos[1])) ? [{ path: `${UNKNOWN_CWD}/${pos[1]}`, op: 'write' as const, by: 'git clone' }] : [{ path: path.resolve(gcwd, expandHome(pos[1])), op: 'write' as const, by: 'git clone' }]));
      }
      // T340 (contain round): code git runs somewhere else (submodule foreach in every submodule, filter-branch filters in
      // a temporary tree): its relative targets are only known at run time
      const elsewhere = gitProgramOptions(c.rawArgv?.length ? c.rawArgv : c.argv).elsewhere;
      if (elsewhere) out.push({ path: `${UNKNOWN_CWD}/<files of code git runs elsewhere>`, op: 'write', by: elsewhere });
      // T441 (contain round): subcommands that write files their arguments name
      const opnds =(dd < 0 ? rest : rest.slice(0, dd)).filter((x) => !x.startsWith('-'));
      if (sub === 'bundle' && rest[0] === 'create' && opnds[1] !== undefined) add(opnds[1], 'write', 'git bundle create');
      // merge-file writes its first file unless -p / --stdout
      if (sub === 'merge-file' && !rest.some((x) => x === '-p' || x === '--stdout' || /^-[a-z]*p/.test(x))) {
        const files = (c.rawArgv ?? c.argv).slice(1).filter((x) => !x.startsWith('-')).slice(-3);
        if (files.length === 3) add(files[0], 'write', 'git merge-file');
        else out.push({ path: `${UNKNOWN_CWD}/<git merge-file>`, op: 'write', by: 'git merge-file' });
      }
      // init DIR (or GIT_DIR=DIR, --separate-git-dir DIR) creates the repository and its hooks there
      if (sub === 'init') {
        const raw = c.rawArgv ?? c.argv;
        const ii = parseGitGlobal(raw).subs.find((k) => raw[k] === 'init') ?? -1;
        const parsed = ii >= 0 ? parseGitArgs('init', raw.slice(ii + 1)) : undefined;
        const dir = parsed && !parsed.problems.length ? parsed.operands[0] : opnds[0];
        const sep = parsed?.options.find((o) => o.id === 'separate-git-dir')?.value;
        const gd = c.env?.GIT_DIR;
        if (dir !== undefined) add(dir, 'write', 'git init');
        if (sep !== undefined) add(sep, 'write', 'git init --separate-git-dir');
        if (gd !== undefined) add(gd, 'write', 'git init (GIT_DIR)');
        if (!parsed || parsed.problems.length) out.push({ path: `${UNKNOWN_CWD}/<git init>`, op: 'write', by: 'git init (options this check cannot place)' });
      }
      // checkout-index --prefix=P writes the index's files under P
      if (sub === 'checkout-index') {
        const pre = rest.map((x, k) => (/^--prefix=/.test(x) ? x.slice(9) : x === '--prefix' ? rest[k + 1] : undefined)).find((x) => x !== undefined);
        if (pre === undefined) out.push({ path: workTop(gcwd), op: 'some', by: 'git checkout-index' });
        else if (/\/$/.test(pre)) out.push(computedTarget(pre) ? { path: `${UNKNOWN_CWD}/${pre}`, op: 'write', by: 'git checkout-index --prefix' } : { path: path.resolve(gcwd, expandHome(pre)), op: 'tree', by: 'git checkout-index --prefix' });
        else out.push({ path: `${UNKNOWN_CWD}/${pre}<files>`, op: 'write', by: 'git checkout-index --prefix' });
      }
      // sparse-checkout set/add/init/reapply/disable remove (and restore) work-tree files outside the cone
      if (sub === 'sparse-checkout' && /^(?:set|add|init|reapply|disable)$/.test(opnds[0] ?? '')) out.push({ path: workTop(gcwd), op: 'some', by: `git sparse-checkout ${opnds[0]} (removes work-tree files outside the cone)` });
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
  // round 3 (verify-fn3 oracle): find's -fprint / -fprint0 / -fls / -fprintf FILE write FILE (where find runs)
  if (FIND_PROGRAMS.has(prog)) for (let k = 1; k < args.length; k++) if (/^-(?:fprint0?|fls|fprintf)$/.test(args[k]!) && args[k + 1] !== undefined) add(args[k + 1], 'write', `${prog} ${args[k]}`);
  // round 3 (verify-fn3 oracle): `history -w FILE` / `-a FILE` write the history to FILE
  if (prog === 'history') {
    const at = args.findIndex((a) => /^-[a-z]*[wa]/.test(a));
    const f = at >= 0 ? args.slice(at + 1).find((a) => !a.startsWith('-')) : undefined;
    if (f !== undefined) add(f, 'write', 'history -w');
    // T471 final review: without a file operand the history goes to $HISTFILE
    else if (at >= 0) add(c.histfile ?? '$HISTFILE', 'write', 'history -w ($HISTFILE)');
  }
  // T441 (contain round): writers whose output the tables above did not name
  {
    const rw = (rawArgv?.length ? rawArgv : c.argv).slice(1);
    /** values of long options (exact names or unique prefixes from `min` characters) and short ones, as written */
    const values = (longs: string[], shorts: string[] = [], min = 0): string[] => {
      const vs: string[] = [];
      for (let k = 0; k < rw.length; k++) {
        const a = rw[k]!;
        if (a === '--') break;
        const name = a.replace(/=[\s\S]*$/, '');
        if (a.startsWith('--') && longs.some((l) => l === name || (min && name.length >= min && l.startsWith(name)))) vs.push(a.includes('=') ? a.slice(a.indexOf('=') + 1) : (rw[++k] ?? ''));
        else for (const s of shorts) if (a === s) vs.push(rw[++k] ?? '');
        else if (a.startsWith(s) && a.length > 2 && /^-[A-Za-z]$/.test(s)) vs.push(a.slice(2));
      }
      return vs.filter((v) => v !== '');
    };
    if (prog === 'shuf') for (const v of values(['--output'], ['-o'], 3)) add(v, 'write', 'shuf -o');
    if (prog === 'node' || prog === 'nodejs') {
      const nodeOpts = (c.env?.NODE_OPTIONS ?? '').split(/\s+/).filter(Boolean);
      rw.unshift(...nodeOpts);
      for (const v of values(['--redirect-warnings', '--cpu-prof-name', '--heap-prof-name', '--report-filename', '--test-reporter-destination', '--trace-event-file-pattern'])) add(v, 'write', 'node output option');
      for (const v of values(['--cpu-prof-dir', '--heap-prof-dir', '--diagnostic-dir', '--report-directory', '--report-dir'])) add(v, 'write', 'node output directory');
      for (const k of ['NODE_V8_COVERAGE', 'NODE_REDIRECT_WARNINGS']) if (c.env?.[k]) add(c.env[k], 'write', k);
    }
    // mktemp without a template (or with -t) names the file in -p DIR / --tmpdir=DIR, else in $TMPDIR
    if (prog === 'mktemp' && !rw.some((a) => a === '-u' || a === '--dry-run')) {
      const tmpl = rw.filter((a, k) => !a.startsWith('-') && !/^(?:-p|--tmpdir|--suffix)$/.test(rw[k - 1] ?? ''))[0];
      const dir = values(['--tmpdir'], ['-p'], 3)[0] ?? (tmpl === undefined || rw.some((a) => /^-[A-Za-z]*t/.test(a)) ? c.env?.TMPDIR : undefined);
      if (dir !== undefined) add(path.join(dir, path.basename(tmpl ?? 'tmp.XXXXXXXXXX')), 'write', 'mktemp (a new file in this directory)');
    }
    // git's trace variables name a file (an absolute path) the trace is written to, by any git the line runs
    for (const [k, v] of Object.entries(c.env ?? {})) if (/^GIT_TRACE\w*$/.test(k) && (v.startsWith('/') || /[$`~]/.test(v))) add(v, 'write', k);
  }
  // T471 (contain round): an interactive bash (`bash -i`, `-il`, `--login -i`) saves its history to $HISTFILE at exit
  if (/^r?bash$/.test(prog) && (rawArgv?.length ? rawArgv : c.argv).slice(1).some((a) => /^-[A-Za-z]*i[A-Za-z]*$/.test(a) && !/^-[A-Za-z]*c/.test(a))) add(c.histfile ?? '$HISTFILE', 'write', 'bash -i (saves its history to $HISTFILE at exit)');
  // T441: the files other programs write because the command line names them (output options, output operands,
  // prefixes, in-place rewrites, archives, patches): one table (shellWriters.ts); a program no table knows that gets a
  // long output option (`--output F`) writes F too
  // (bash expands globs before the program sees them: `bzip2 tests/*.ts` compresses each match)
  const raw = (rawArgv?.length ? rawArgv : c.argv).flatMap((w, k) => (k > 0 && /[*?[]/.test(w) && !/[\s{}$]/.test(w) && !c.quotedGlob?.includes(w) ? globNames(cwd, w) : [w]));
  const stdin = c.redirs.find((r) => r.op === '<')?.target;
  const named = NAMED_WRITERS.has(prog) ? namedWrites(raw, cwd, stdin) : undefined;
  for (const x of named?.writes ?? []) {
    const from = out.length;
    add(x.path, x.op, x.by);
    if (x.under) for (const w of out.slice(from)) w.under = x.under;
  }
  // (final review, T473: a program the tool starts is an unknown PROGRAM, which no sandbox makes safe)
  if (named?.unknown) out.push({ path: `${UNKNOWN_CWD}/<files named at run time>`, op: 'write', by: named.unknown, ...(named.program ? { unknownProgram: true as const } : {}) });
  if (!NAMED_WRITERS.has(prog) && !HANDLED.has(prog)) {
    for (const x of genericOutputs(raw)) add(x.path, x.op, x.by);
    // T441: a program the analysis does not know at all, given a path: it may write it (the policy asks only when the
    // path is protected; readers, runners and the programs above never get this)
    if (!KNOWN_NON_WRITERS.has(prog) && !c.wrappers?.includes('xargs')) for (const a of maybePaths(raw.slice(1), cwd)) add(a, 'maybe', `${prog}, which this check does not know`);
  }
  // T348 (fuzz): inline interpreter code that writes or deletes files (`python3 -c "open('x','w')"`, `os.remove`,
  // `shutil.rmtree`, `perl -e 'unlink "x"'`, `fs.writeFileSync` …): the path arguments of those calls are targets; a
  // path that is not a string literal is only known at run time (the policy asks)
  // T348/T349 round 3: every -e of the line and a program read from a here-string / here-document, aliases resolved
  const inline = inlineCode(c);
  // T348 (contain round): a library loaded by an option whose functions act on @ARGV / ARGV (perl -MExtUtils::Command
  // -e rm_f F, ruby -run -e rm F) or that the analysis does not model writes what it is given: only known at run time
  if (inline && /^(?:perl|ruby)$/.test(inline.lang)) {
    const mods = (rawArgv?.length ? rawArgv : c.argv).slice(1).flatMap((w, k, all) => (/^-[Mm]-?$|^-r$/.test(w) ? [all[k + 1] ?? ''] : /^-[Mm]-?./.test(w) ? [w.replace(/^-[Mm]-?/, '')] : /^-r./.test(w) && inline.lang === 'ruby' ? [w.slice(2)] : []));
    const odd = mods.find((m) => !/^(?:strict|warnings|utf8|feature|constant|English|Data::Dumper|List::Util|Scalar::Util|JSON(?:::PP)?|Time::HiRes|Time::Piece|Getopt::Long|Encode|open(?:=.*)?|json|set|pp|time|date|securerandom|digest|base64|shellwords|optparse|ostruct|benchmark|bigdecimal|prime|English)(?:=.*)?$/.test(m.replace(/=.*$/, '')));
    if (odd !== undefined) out.push({ path: `${UNKNOWN_CWD}/<files named by ${prog} code>`, op: 'write', by: `${prog} code that writes files it names at run time (it loads ${odd || 'a module'}, whose functions this check does not model)` });
  }
  for (const code of inline?.codes ?? []) {
    const canon = canonicalCode(inline!.lang, code);
    const fx = inlineFileWrites(canon.code, inline!.lang);
    for (const t of fx.targets) add(t.path, t.op, `${prog} code`, false);
    const why = fx.unknown ?? canon.unknown;
    if (why) out.push({ path: `${UNKNOWN_CWD}/<files named by ${prog} code>`, op: 'write', by: `${prog} code that writes files it names at run time (${why})` });
  }
  return out;
}

/**
 * T356 round 3: what one option word of sed / perl / ruby says about in-place editing, by the program's grammar: sed
 * (`-bsnrzuE` flags, `-e`/`-f`/`-l` take a value, `-i` takes the REST of the group as its suffix); perl / ruby (`-0` and
 * `-l` take attached digits, `-e -E -I -M -m -x -C -r` a value, `-i` the rest as its suffix).
 */
function inPlaceGroup(prog: string, a: string): { inPlace: boolean; suffix?: string } | undefined {
  if (!/^-[^-]/.test(a)) return undefined;
  const perlish = prog === 'perl' || prog === 'ruby';
  for (let k = 1; k < a.length; k++) {
    const ch = a[k]!;
    if (ch === 'i') return { inPlace: true, suffix: a.slice(k + 1) };
    if (perlish) {
      if (ch === '0' || ch === 'l') {
        while (k + 1 < a.length && /[0-9a-fA-FxX]/.test(a[k + 1]!) && (ch === '0' || /[0-7]/.test(a[k + 1]!))) k++;
        continue;
      }
      if ('eEIMmxCrd'.includes(ch)) return undefined;
      if (!/[A-Za-z]/.test(ch)) return undefined;
    } else {
      if ('efl'.includes(ch)) return undefined;
      if (!'bsnrzuE'.includes(ch)) return undefined;
    }
  }
  return undefined;
}

/** Programs targetsOf's own switch (and its find/fd and interpreter-code parts) handles. */
const HANDLED = new Set(['history', 'tee', 'cp', 'install', 'ln', 'mv', 'rsync', 'sed', 'gsed', 'perl', 'ruby', 'truncate', 'touch', 'mkdir', 'chmod', 'chown', 'chgrp', 'shred', 'rm', 'unlink', 'rmdir', 'dd', 'curl', 'wget', 'tar', 'gtar', 'bsdtar', '7z', '7za', 'git', 'find', 'gfind', 'bfs', 'fd', 'fdfind']);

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
  // (final review, T340: no program that runs its arguments is here: nohup, nice, timeout, watch, xargs, parallel,
  // sudo, doas, su, strace, ltrace, valgrind, perf, gdb, lldb, time, stdbuf, setsid, chroot, unshare, nsenter, flock
  // are wrappers or unknown runners, never "known not to write")
  ...['ps', 'top', 'htop', 'pgrep', 'pkill', 'killall', 'renice', 'yes', 'tput', 'clear', 'reset', 'stty', 'tty', 'locale', 'uptime', 'free', 'vmstat', 'iostat', 'lscpu', 'lsblk', 'nproc', 'getconf', 'systemctl', 'journalctl', 'service', 'logger', 'notify-send', 'open', 'xdg-open', 'code', 'cursor', 'subl', 'idea'],
]);

/** T441: the words of an unknown program that may name files (not options; `--x=VALUE` values too). */
function maybePaths(words: string[], cwd: string): string[] {
  const out: string[] = [];
  for (const w of words) {
    const v = /^--?[A-Za-z][\w-]*=(.+)$/.exec(w)?.[1] ?? (w.startsWith('-') ? undefined : w);
    if (v === undefined || v === '' || /^[a-z][\w+.-]*:\/\//i.test(v) || /^[\d.,:%+-]+$/.test(v)) continue;
    // a word that looks like a path or a file name (has a `/`, a dot-extension or a leading dot)
    // (final review, T441: or a file or directory that exists where it runs: `mytool tests`)
    if (/\//.test(v) || /^\.|\.[A-Za-z0-9]{1,8}$/.test(v) || (!/[$`*?[]/.test(v) && fs.existsSync(path.resolve(cwd, v)))) out.push(v);
  }
  return out.slice(0, 64);
}

/** T348 round 3: the language and the inline code of an interpreter command line (every -e of perl/ruby/lua …). */
function inlineCode(c: SimpleCommand): { lang: string; codes: string[] } | undefined {
  const [p, ...a] = c.argv;
  if (!p) return undefined;
  const lang = /^(?:python\d*(?:\.\d+)?|pypy\d*)$/.test(p) ? 'python' : /^(?:node|nodejs|deno|bun|tsx|ts-node(?:-\w+)?)$/.test(p) ? 'node' : /^(?:perl|ruby|php|lua|luajit)$/.test(p) ? p.replace(/^luajit$/, 'lua') : undefined;
  if (!lang) return undefined;
  const codes: string[] = [];
  if ((p === 'deno' || p === 'bun') && a[0] === 'eval' && a[1] !== undefined) codes.push(a[1]);
  // final review (T348): node's options as written (`-pe CODE` is --print --eval; the canonical split of `-pe` is wrong)
  if (lang === 'node') {
    const raw = c.rawArgv?.slice(1) ?? a;
    for (let k = 0; k < raw.length; k++) {
      const w = raw[k]!;
      if (w === '--' || !w.startsWith('-')) break;
      const eq = /^--(?:eval|print)=([\s\S]*)$/.exec(w);
      if (eq) codes.push(eq[1]!);
      else if (/^(?:-[pe]+|--eval|--print)$/.test(w) && raw[k + 1] !== undefined) codes.push(raw[++k]!);
      else if (/^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--env-file|--title|--stack-size|--max-old-space-size)$/.test(w)) k++;
    }
    if (c.stdinCode !== undefined) codes.push(c.stdinCode);
    return codes.length ? { lang, codes } : undefined;
  }
  const flag = lang === 'python' ? /^-c$/ : lang === 'php' ? /^-r$/ : /^(?:-e|-E)$/;
  for (let k = 0; k < a.length; k++) {
    if (a[k] === '--') break;
    if (flag.test(a[k]!) && a[k + 1] !== undefined) {
      codes.push(a[k + 1]!);
      k++;
      // python -c CODE: the rest are its arguments
      if (lang === 'python') break;
    }
  }
  if (c.stdinCode !== undefined) codes.push(c.stdinCode);
  return codes.length ? { lang, codes } : undefined;
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * T348 round 3: interpreter code with its aliases resolved to the names FILE_CALL knows (`import os as o; o.remove`,
 * `from os import remove as r; r(…)`, `const {unlinkSync: u} = require('fs')`, `require('fs').promises.rm`, perl's
 * File::Path rmtree / File::Copy, lua's io.open, php's copy/touch), or `unknown` when the code reaches functions in a
 * way no text can follow (getattr, a computed require, `fs[name]`, perl symbolic references, ruby send, lua _G[…]),
 * or uses a library that writes files by other calls (sqlite3, zipfile, tarfile, shelve, pandas to_csv …).
 */
export function canonicalCode(lang: string, code: string): { code: string; unknown?: string } {
  // final review (T348): `os . remove` is `os.remove` (blanks around a `.` outside string literals)
  let c = collapseDots(code);
  let unknown: string | undefined;
  // a chdir in the code moves every relative path after it (os.chdir, process.chdir, perl/php chdir, Dir.chdir)
  if (/(?:\b(?:os|process|Dir|Deno)\s*\.\s*f?chdir\b|(?<![\w.$:])chdir\b|\bos\s*\.\s*fchdir\b)/.test(maskStrings(c))) unknown = 'it changes its directory (chdir), so its relative paths are only known at run time';
  const sub = (name: string, to: string, call = false) => {
    c = c.replace(new RegExp(`(?<![\\w.$])${reEsc(name)}${call ? '(?=\\s*\\()' : '\\.'}`, 'g'), call ? to : `${to}.`);
  };
  // T348 (contain round): features the reading below does not model are unknown, never harmless: python's dynamic
  // access (sys.modules, dunder lookups), a builtin used as a value (`f = open`); perl's in-place edit by `$^I`, sysopen,
  // POSIX:: and IO::File / Tie::File / File::Temp; ruby's `$-i`; php callables named by a string (`array_map("unlink",…)`)
  {
    const mc = maskStrings(c);
    if (lang === 'python' && (/\bsys\s*\.\s*modules\b|__getattribute__|__getattr__|__class__|__subclasses__|__globals__|__code__|__reduce(?:_ex)?__|__self__|__func__/.test(mc) || /(?<![\w.])open\b(?!\s*\()/.test(mc.replace(/\bfrom\s+[\w.]+\s+import\b[^;\n]*|\bimport\b[^;\n]*/g, '')))) unknown = 'it reaches functions dynamically or uses a builtin as a value';
    else if (lang === 'perl' && /\$\^I\b|\bsysopen\b|\bPOSIX\s*::|\bIO::File\b|\bTie::File\b|\bFile::Temp\b|\bsyswrite\b|\bselect\s*\(\s*\w+\s*\)/.test(mc)) unknown = 'it edits or opens files by means this check does not model ($^I, sysopen, POSIX, IO::File …)';
    else if (lang === 'ruby' && /\$-i\b|\$PROGRAM_NAME|\bARGF\b|\bFile\s*\.\s*new\b|\bIO\s*\.\s*(?:sysopen|new|copy_stream)\b|\bPathname\b|\bTempfile\b/.test(mc)) unknown = 'it edits or opens files by means this check does not model ($-i, ARGF, File.new, Pathname …)';
    else if (lang === 'php' && /["'](?:unlink|rmdir|rename|copy|touch|chmod|chown|mkdir|symlink|link|file_put_contents|fopen|fwrite|tempnam|move_uploaded_file)["']/.test(c)) unknown = 'it names a file function in a string (a callable)';
  }
  if (lang === 'python') {
    if (/\b(?:getattr|globals|locals|vars|methodcaller|attrgetter)\s*\(|__dict__|__builtins__/.test(c)) unknown = 'it reaches functions by name (getattr, globals …)';
    else if (/\bimport\s+(?:[\w.]+\s*,\s*)*(?:sqlite3|zipfile|tarfile|shelve|dbm|gzip|bz2|lzma|pickle|csv|json|yaml|tempfile|fileinput)\b|\bfrom\s+(?:sqlite3|zipfile|tarfile|shelve|dbm|gzip|bz2|lzma|fileinput)\b|\.to_(?:csv|parquet|excel|json|pickle|feather|hdf|sql|html|latex|markdown|stata)\s*\(|\b(?:np|numpy)\.(?:save\w*|tofile)\s*\(|\.savefig\s*\(|\.tofile\s*\(|\.save\s*\(|\.dump\s*\(/.test(c)) {
      // (json/pickle/csv write through open(), which is analysed; the others open files themselves)
      if (/\b(?:sqlite3|zipfile|tarfile|shelve|dbm|gzip|bz2|lzma|fileinput)\b|\.to_\w+\s*\(|\b(?:np|numpy)\.(?:save\w*|tofile)|\.savefig\s*\(|\.tofile\s*\(|\.save\s*\(/.test(c)) unknown = 'it uses a library that writes files by its own calls';
    }
    for (const m of c.matchAll(/\bimport\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/g)) {
      for (const part of m[1]!.split(',')) {
        const mm = /^\s*([\w.]+)\s+as\s+(\w+)\s*$/.exec(part);
        if (mm) sub(mm[2]!, mm[1]!);
      }
    }
    for (const m of c.matchAll(/\bfrom\s+([\w.]+)\s+import\s+\(?([^)\n;]+)\)?/g)) {
      const mod = m[1]!;
      for (const part of m[2]!.split(',')) {
        const mm = /^\s*(\w+|\*)(?:\s+as\s+(\w+))?\s*$/.exec(part);
        if (!mm) continue;
        if (mm[1] === '*') {
          if (/^(?:os|shutil|pathlib)$/.test(mod)) for (const n of ['remove', 'unlink', 'rmdir', 'removedirs', 'rename', 'renames', 'replace', 'truncate', 'chmod', 'chown', 'mkdir', 'makedirs', 'symlink', 'link', 'utime', 'rmtree', 'move', 'copy', 'copy2', 'copyfile', 'copytree']) sub(n, `${mod}.${n}`, true);
        } else sub(mm[2] ?? mm[1]!, mod === 'pathlib' ? mm[1]! : `${mod}.${mm[1]}`, true);
      }
    }
  } else if (lang === 'node') {
    if (/\brequire\s*\(\s*[^'"`\s)]|\brequire\s*\(\s*`[^`]*\$\{|\bimport\s*\(|\bfs(?:\.promises)?\s*\[|\bReflect\s*\.|\bglobalThis\s*\[|\bprocess\s*\.\s*mainModule|\bmodule\s*\.\s*constructor/.test(c)) unknown = 'it loads modules or reaches functions by a computed name';
    c = c.replace(/\brequire\s*\(\s*(['"`])(?:node:)?fs(\/promises)?\1\s*\)/g, (_m, _q, pr?: string) => (pr ? 'fs.promises' : 'fs'));
    // ESM: import * as X from 'fs', import X from 'fs', import { a as b } from 'fs/promises'
    for (const m of c.matchAll(/\bimport\s+(?:\*\s+as\s+([\w$]+)|([\w$]+))\s+from\s+(['"])(?:node:)?fs(\/promises)?\3/g)) sub((m[1] ?? m[2])!, m[4] ? 'fs.promises' : 'fs');
    for (const m of c.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s+(['"])(?:node:)?fs(\/promises)?\2/g)) {
      for (const part of m[1]!.split(',')) {
        const mm = /^\s*([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(part);
        if (mm) sub(mm[2] ?? mm[1]!, `${m[3] ? 'fs.promises' : 'fs'}.${mm[1]}`, true);
      }
    }
    // const X = fs; const { a: b, c } = fs.promises
    for (const m of [...c.matchAll(/\b(?:const|let|var)\s+([\w$]+)\s*=\s*(fs(?:\.promises)?)\b(?!\s*\.)/g)]) sub(m[1]!, m[2]!);
    for (const m of [...c.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(fs(?:\.promises)?)\b/g)]) {
      for (const part of m[1]!.split(',')) {
        const mm = /^\s*([\w$]+)(?:\s*:\s*([\w$]+))?\s*$/.exec(part);
        if (!mm) continue;
        if (mm[1] === 'promises') sub(mm[2] ?? 'promises', `${m[2]}.promises`);
        else sub(mm[2] ?? mm[1]!, `${m[2]}.${mm[1]}`, true);
      }
    }
  } else if (lang === 'perl') {
    if (/&\s*\{|&\s*\$|->\s*can\b|\*\s*\{|\bno\s+strict\b|\bdo\s+["'$]|\brequire\s+\$/.test(c)) unknown = 'it calls functions by a computed name';
    if (/\bpath\s*\(|Path::Tiny|File::Slurp|->\s*(?:spew|append|remove|move|copy)\b/.test(c)) unknown ??= 'it uses a library that writes files by its own calls';
    c = c.replace(/\bFile::(?:Path|Copy)::/g, '');
    // bare calls without parentheses (`rmtree "tests"`, `move $a, $b`)
    c = c.replace(/(?<![\w:$>])(rmtree|remove_tree|mkpath|make_path|move|copy)\s+(?!\()([^;\n]+)/g, '$1($2)');
    sub('rmtree', 'shutil.rmtree', true);
    sub('remove_tree', 'shutil.rmtree', true);
    sub('mkpath', 'os.makedirs', true);
    sub('make_path', 'os.makedirs', true);
    sub('move', 'shutil.move', true);
    sub('copy', 'shutil.copy', true);
  } else if (lang === 'lua') {
    if (/\b(?:_G|_ENV)\s*\[|\bload(?:string|file)?\s*\(|\bdofile\b|\brequire\s*\(?\s*[^'"\s(]/.test(c)) unknown = 'it loads code or reaches functions by a computed name';
    c = c.replace(/\bio\s*\.\s*open\b/g, 'open');
  } else if (lang === 'ruby') {
    if (/\.\s*(?:send|public_send|__send__|method|instance_variable_get)\s*[(:]|\bconst_get\b|\binstance_eval\b|\bclass_eval\b/.test(c)) unknown = 'it calls methods by a computed name';
    c = c.replace(/\bIO\s*\.\s*write\b/g, 'File.write');
  } else if (lang === 'php') {
    if (/\$\w+\s*\(|\bcall_user_func(?:_array)?\b|\$\{/.test(c)) unknown = 'it calls functions by a computed name';
    sub('copy', 'shutil.copy', true);
    sub('touch', 'os.utime', true);
  }
  return { code: c, ...(unknown ? { unknown } : {}) };
}

/** Final review (T348): blanks around a `.` between names, outside string literals, removed (`os . remove` → `os.remove`). */
function collapseDots(code: string): string {
  const masked = maskStrings(code);
  let out = '';
  let last = 0;
  for (const m of masked.matchAll(/(?<=[\w)\]$])\s*\.\s*(?=[A-Za-z_$])/g)) {
    if (!/\s/.test(m[0])) continue;
    out += code.slice(last, m.index!) + '.';
    last = m.index! + m[0].length;
  }
  return out + code.slice(last);
}

/** T348: file-changing calls of Python, Perl, Ruby, Node, Deno, Bun and PHP (name, then `(` or a Perl bare call). */
const FILE_CALL = /(\bPath\s*\(\s*(?<recv>[^()]*?)\s*\)\s*)?(?<name>\bos\.(?:remove|unlink|rmdir|removedirs|rename|renames|replace|truncate|chmod|chown|lchown|mkdir|makedirs|symlink|link|utime|open)|\bshutil\.(?:rmtree|move|copy\w*)|\.(?:unlink|rmdir|touch|mkdir|rename|replace|chmod|symlink_to|hardlink_to|write_text|write_bytes)|\bopen|\bfopen|\bfile_put_contents|\bFile\.(?:write|delete|unlink|rename|truncate|chmod|symlink|link|open)|\bFileUtils\.\w+|\bDir\.(?:mkdir|rmdir|delete|unlink)|\bfs(?:\.promises)?\.(?:writeFile\w*|appendFile\w*|unlink\w*|rm\w*|rename\w*|copyFile\w*|cp\w*|mkdir\w*|truncate\w*|chmod\w*|chown\w*|symlink\w*|link\w*|createWriteStream|utimes\w*|open(?:Sync)?|lchown\w*|lutimes\w*)|\b(?:writeFileSync|appendFileSync|unlinkSync|rmSync|rmdirSync|renameSync|copyFileSync|mkdirSync|truncateSync)|\bDeno\.(?:writeTextFile\w*|writeFile\w*|remove\w*|rename\w*|mkdir\w*|truncate\w*|chmod\w*|chown\w*|symlink\w*|link\w*|copyFile\w*|create\w*|open\w*|utime\w*|makeTemp\w*)|\bBun\.write|(?<![.\w$])(?:unlink|rmdir|rename|truncate|chmod|chown|mkdir|symlink|link|utime))\b\s*(?<paren>\(?)/g;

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

/**
 * The value of a PLAIN string literal, or undefined (final review, T348: fail closed). Plain: one quoted string with no
 * escape at all (`\x2f`, `\/`), no quote of its own kind inside (adjacent literals `'a' 'b'`, perl `"a"."b"`, triple
 * quotes), no interpolation (`${…}` templates, f-strings with `{`, perl/ruby/php `"$x"` / `"@x"` / `"#{x}"`), and only the
 * prefixes `r`/`b`/`u` (python). Anything the language would compute is not a plain literal.
 */
function literal(piece: string | undefined, lang = 'python'): string | undefined {
  const m = /^([rRbBuUfF]{0,2})(["'`])([\s\S]*)\2$/.exec((piece ?? '').trim());
  if (!m) return undefined;
  const [, prefix, q, body] = m as unknown as [string, string, string, string];
  if (body.includes(q) || body.includes('\\')) return undefined;
  if (/[fF]/.test(prefix) && /[{}]/.test(body)) return undefined;
  if (prefix && lang !== 'python') return undefined;
  if (q === '`' && (lang !== 'node' || body.includes('${'))) return undefined;
  if (q === '"' && /^(?:perl|ruby|php)$/.test(lang) && /[$@]|#\{/.test(body)) return undefined;
  return body;
}

/** T348: what inline interpreter code writes or deletes: literal targets, and why others are unknown. */
export function inlineFileWrites(code: string, lang = 'python'): { targets: { path: string; op: ShellWrite['op'] }[]; unknown?: string } {
  const targets: { path: string; op: ShellWrite['op'] }[] = [];
  let unknown: string | undefined;
  const masked = maskStrings(code);
  const lit = (piece: string | undefined) => literal(piece, lang);
  const need = (piece: string | undefined, op: ShellWrite['op'], what: string) => {
    const v = lit(piece);
    if (v !== undefined) {
      if (v.trim()) targets.push({ path: v, op });
    } else unknown ??= what;
  };
  for (const m of code.matchAll(FILE_CALL)) {
    const name = m.groups!.name!;
    const at = m.index! + m[0].length;
    // (a name inside a string literal is text, not a call)
    if (masked.slice(m.index!, m.index! + m[0].length) !== code.slice(m.index!, m.index! + m[0].length) && !m[1]) continue;
    // final review (T348): a file function used as a value, not called (`f = os.remove`, `map(os.remove, …)`,
    // `(os.remove)(…)`, `const u = require('fs').unlinkSync`): what it is called with is only known at run time.
    // (perl, ruby, php and lua call without parentheses: that is a call, read to the end of the statement)
    if (!m.groups!.paren && /^(?:python|node)$/.test(lang) && ((/\./.test(name) && !name.startsWith('.')) || /Sync$/.test(name))) {
      unknown ??= `${name} used as a value (called with arguments only known at run time)`;
      continue;
    }
    // the argument text: up to the matching `)` (or, for a call without parentheses, the end of the statement)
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
      if (/^(?:python|node)$/.test(lang) && !/^(?:unlink|rmdir|rename|truncate|chmod|chown|mkdir|symlink|link|utime|open)$/.test(name)) continue;
      text = code.slice(at).split(/[;\n]|\bor\b|\|\||\bif\b|\bunless\b|\bdo\b|\{/)[0]!;
    }
    const args = splitArgs(text);
    // T348 (contain round): unpacked or spread arguments (`open(*['x','w'])`, `fs.rmSync(...a)`): only known at run time
    if (args.some((x) => /^(?:\*|\.\.\.)/.test(x))) {
      unknown ??= `${name}() with unpacked arguments`;
      continue;
    }
    const base = name.replace(/^.*[.]/, '');
    if (name.startsWith('.')) {
      // a method: only a path object's (`Path('x').unlink()`); `.replace`/`.rename` on anything else is a string method
      const recv = m.groups!.recv;
      if (recv === undefined) {
        if (/^(?:unlink|rmdir|touch|mkdir|write_text|write_bytes|symlink_to|hardlink_to|chmod)$/.test(base)) unknown ??= `${name}() on a path computed at run time`;
        continue;
      }
      // (final review: Path('tests', 'a.test.ts') joins its literal parts; anything else is computed)
      const parts = splitArgs(recv);
      const joined = parts.length > 1 && parts.every((x) => lit(x) !== undefined) ? `'${parts.map((x) => lit(x)).join('/')}'` : recv;
      need(joined, /^(?:unlink|rmdir)$/.test(base) ? 'remove' : 'write', `${name}() on a path computed at run time`);
      if (/^(?:rename|replace)$/.test(base)) need(args[0], 'write', `${name}() to a path computed at run time`);
      continue;
    }
    if (/^fs(?:\.promises)?\.open(?:Sync)?$|^Deno\.open\w*$/.test(name)) {
      // node fs.open(path, flags): a read with no flags or 'r'/'rs'; any other (or computed) flags write
      const flags = name.startsWith('Deno') ? undefined : args[1];
      if (flags !== undefined && /^['"`]rs?['"`]$/.test(flags.trim())) continue;
      if (!name.startsWith('Deno') && flags === undefined) continue;
      need(args[0], 'write', `${name}() of a path computed at run time`);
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
        const mode = lit(args[k]) ?? '';
        if (!/^\s*(?:\+?>|>>|\+<)/.test(mode)) continue;
        const rest = mode.replace(/^\s*(?:\+?>>?|\+<)\s*/, '');
        if (rest) targets.push({ path: rest, op: 'write' });
        else need(args[k + 1], 'write', 'Perl open of a path computed at run time');
        continue;
      }
      const modeArg = args.find((x) => /^mode\s*=/.test(x))?.replace(/^mode\s*=\s*/, '') ?? args[1];
      const mode = lit(modeArg);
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
      const lits = args.filter((x) => lit(x) !== undefined);
      if (!lits.length) unknown ??= `${name}() of a path computed at run time`;
      for (const x of lits) need(x, op, '');
    };
    if (/unlink|remove|rmdir|rmtree|\.rm\w*$|delete|^rmSync$/.test(name)) all('remove');
    else if (/^(?:chmod|chown|utime)$/.test(name) || /^FileUtils\./.test(name)) all('write'); // Perl chmod(MODE, FILES…), FileUtils.x(paths…)
    else need(args[0], 'write', `${name}() of a path computed at run time`);
  }
  return { targets, ...(unknown ? { unknown } : {}) };
}

/** Final review (T472): what a glob expansion stands for when this check cannot list it exactly (a `$`: computed at run time). */
export const GLOB_UNKNOWN = '${__glob_only_known_at_run_time__}';

/**
 * T345: the names a glob operand expands to in `cwd` (directories as written), or the word itself. Final review (T472):
 * by bash's own matching (bashGlob.ts: `[!x]` negation, classes, the leading-dot rule) and the shell options the line
 * sets (nocaseglob, dotglob / GLOBIGNORE, globstar's `**`); a pattern it cannot model, or more names than it lists, also
 * gives GLOB_UNKNOWN (a target only known at run time), never a silently short list.
 */
function globNames(cwd: string, w: string): string[] {
  if (!/[*?[]/.test(w)) return [w];
  const segs = w.split('/');
  if (!segs.some(hasGlob)) return [w];
  let partial: string[] = [w.startsWith('/') ? '/' : ''];
  let unknown = false;
  const join = (pre: string, n: string) => (pre ? path.join(pre, n) : n);
  for (const [k, seg] of segs.entries()) {
    if (k === 0 && seg === '') continue;
    const next: string[] = [];
    const last = k === segs.length - 1;
    for (const pre of partial) {
      if (!hasGlob(seg)) {
        next.push(join(pre, seg.replace(/\\(.)/g, '$1')));
        continue;
      }
      const base = path.resolve(cwd, expandHome(pre || '.'));
      if (GLOB_OPTS.globstar && seg === '**') {
        // zero or more directories (every file too when it is the last segment)
        next.push(...(last ? [] : [pre]));
        const queue: string[] = [''];
        while (queue.length && next.length < 2000) {
          const rel = queue.shift()!;
          let ents: fs.Dirent[] = [];
          try {
            ents = fs.readdirSync(path.join(base, rel), { withFileTypes: true });
          } catch {
            continue;
          }
          for (const e of ents) {
            if (e.name.startsWith('.') && !GLOB_OPTS.dotglob) continue;
            const r = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) {
              next.push(join(pre, r));
              queue.push(r);
            } else if (last) next.push(join(pre, r));
          }
        }
        if (queue.length || next.length >= 2000) unknown = true;
        continue;
      }
      const m = segmentMatcher(seg, { nocase: GLOB_OPTS.nocase, dotglob: GLOB_OPTS.dotglob });
      if (!m) {
        unknown = true;
        continue;
      }
      try {
        for (const n of fs.readdirSync(base)) if (m(n)) next.push(join(pre, n));
      } catch {
        /* not a directory */
      }
    }
    if (next.length > 500) unknown = true;
    partial = next.slice(0, 500);
    if (!partial.length) return unknown ? [w, GLOB_UNKNOWN] : [w];
  }
  return [...(partial.length ? partial : [w]), ...(unknown ? [GLOB_UNKNOWN] : [])];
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
/** The top of the work tree `dir` is in (where `.git` is), or `dir` itself. */
function workTop(dir: string): string {
  const g = findGitDir(dir);
  return g && path.basename(g) === '.git' ? path.dirname(g) : dir;
}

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
function gitConfigTarget(args0: string[], cwd: string, gitDir: string | undefined, env: Record<string, string> = {}): string[] {
  const words: string[] = [];
  let file: string | undefined;
  let scope: 'local' | 'global' | 'system' | 'worktree' = 'local';
  let writeOp = false;
  // T501: git config's options by parse-options' grammar (`--glob`, `--fil F`, `--sys`, `--replace`), and (final
  // review, T342/T479) its short clusters: `-zf F` / `-zfF` are --null --file F (the round-3 reading of the words as
  // written lost them). Every option is taken from the parse, never from the word's spelling.
  const p = parseGitArgs('config', args0)!;
  // an ambiguous or unknown option may be --global / --system / --file: every one of those files counts, and the
  // word after it (or its `=value`) may be the file
  const unsure = p.problems.length > 0;
  const maybeFiles: string[] = [];
  if (unsure) for (let k = 0; k < args0.length; k++) if (/^--/.test(args0[k]!) && !p.options.some((x) => x.at === k)) {
    const a = args0[k]!;
    const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : args0[k + 1];
    if (v !== undefined && !v.startsWith('-')) maybeFiles.push(v);
  }
  for (const o of p.options) {
    if (o.negated) continue;
    if (/^(?:get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list|blob)$/.test(o.id)) return [];
    if (o.id === 'file') file = o.value;
    else if (o.id === 'global') scope = 'global';
    else if (o.id === 'system') scope = 'system';
    else if (o.id === 'worktree') scope = 'worktree';
    else if (/^(?:unset|unset-all|add|replace-all|rename-section|remove-section|edit)$/.test(o.id)) writeOp = true;
  }
  words.push(...p.operands);
  // git ≥ 2.46 subcommands
  if (words[0] === 'get' || words[0] === 'list') return [];
  if (/^(?:set|unset|rename-section|remove-section|edit)$/.test(words[0] ?? '')) writeOp = true;
  if (!writeOp && words.length < 2 && !unsure) return [];
  // the repository's own config is not reported: identity and tracking edits (`git config user.name x`) are kept by
  // design (permissions/gitConfigAdopt.ts), a key that runs a program is analysed as that program or unknown
  // (approver/normalize.ts gitCommandSettings), and the adoption guard restores such keys after the command
  const own = (f: string) => {
    const g = gitDir ?? findGitDir(cwd);
    return !!g && (f === path.join(g, 'config') || f === path.join(g, 'config.worktree'));
  };
  const at = (f: string) => (computedTarget(expandHome(f)) ? f : path.resolve(cwd, expandHome(f)));
  if (file !== undefined) {
    const f = at(file);
    // T476 (round 3 campaign): a `~` in `--file=~/x` or a stuck `-f~/x` is not expanded by bash (not an assignment
    // word), only in a separate `-f ~/x`: the canonical form no longer tells which, so both files count
    const literal = /^~/.test(file) ? path.resolve(cwd, file) : undefined;
    return [...(own(f) ? [] : [f]), ...(literal && literal !== f ? [literal] : [])];
  }
  // T342 round 3: GIT_CONFIG=F is --file F when none is given (git-config(1)); GIT_CONFIG_GLOBAL / GIT_CONFIG_SYSTEM
  // move the global and system files (both the moved and the usual file are reported: fail closed)
  const out: string[] = [];
  if (env.GIT_CONFIG !== undefined && env.GIT_CONFIG !== '') {
    const f = at(env.GIT_CONFIG);
    if (!own(f)) out.push(f);
  }
  for (const f of maybeFiles) out.push(at(f));
  if (scope === 'global' || unsure) out.push(path.join(os.homedir(), '.gitconfig'), ...(env.GIT_CONFIG_GLOBAL ? [at(env.GIT_CONFIG_GLOBAL)] : []));
  if (scope === 'system' || unsure) out.push('/etc/gitconfig', ...(env.GIT_CONFIG_SYSTEM ? [at(env.GIT_CONFIG_SYSTEM)] : []));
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
  // T363 (contain round): `-samefile F` selects F (and its hard links): F itself is deleted or changed
  const same: ShellWrite[] = [];
  if (FIND_PROGRAMS.has(prog!)) for (let k = 0; k < args.length - 1; k++) if (args[k] === '-samefile') same.push(computedTarget(expandHome(args[k + 1]!)) ? { path: `${UNKNOWN_CWD}/${args[k + 1]}`, op: removing ? 'remove' : 'write', by } : { path: path.resolve(cwd, expandHome(args[k + 1]!)), op: removing ? 'remove' : 'write', by: `${by} (-samefile)` });
  // T363 (fuzz): a start path computed at run time (`find $(echo .github) -delete`) is only known when it runs
  return [...same, ...starts.flatMap((s) => braceExpand(s)).map((s) => (computedTarget(expandHome(s)) ? { path: `${UNKNOWN_CWD}/${s}`, op, by } : { path: path.resolve(cwd, expandHome(s)), op, by, ...(filtered && tests.length ? { select: { tests, start: s } } : {}) }))];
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

/** T474 (round 3 campaign): a word and its brace expansions (sh, which is dash on many systems, does not expand braces). */
const withLiteral = (a: string): string[] => [...new Set([a, ...braceExpand(a)])];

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
  if (viaParallel && sep >= 0) return c.argv.slice(sep + 1).filter((a) => !/^:::/.test(a)).flatMap(withLiteral).map(at);
  const piped = prev && (prev.sep === '|' || prev.sep === '|&');
  const fromFile = c.redirs.some((r) => /^\d*<(?!<)/.test(r.op)) || (c.head ?? []).some((a) => /^(?:-a|--arg-file)/.test(a));
  const p = piped ? prev!.argv[0] : undefined;
  // T345 (contain round): literal echo / printf input is read as those programs print it and as xargs then reads it
  // (literalXargsInput); a form either does that this check does not model is input only known at run time
  if (piped && (p === 'echo' || p === 'printf') && !fromFile) {
    const words = literalXargsInput(prev!.argv, c.head ?? []);
    if (words === undefined) return [{ path: `${UNKNOWN_CWD}/<${by} input>`, op: 'write', by: `${by} on input it reads differently from the line (quotes, escapes, formats, a delimiter)` }];
    return words.flatMap(withLiteral).map(at);
  }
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

/**
 * T345 (contain round): the words xargs gets from a literal `echo …` / `printf FORMAT …` (canonical argv), or undefined
 * when either program or xargs reads the text in a way this check does not model. printf: the directives `%s` / `%%`
 * and the escapes `\n` `\t` `\0` `\\`, the format reused for the remaining arguments; echo: no option (`-n` only).
 * xargs: `-0` / `--null` splits at NUL, `-d C` / `--delimiter=C` at C; by default at blanks, and a quote or backslash in
 * the text (which xargs would interpret) is not modelled.
 */
function literalXargsInput(argv: string[], xargsHead: string[]): string[] | undefined {
  const [p, ...args] = argv;
  let text: string;
  if (p === 'echo') {
    let rest = args;
    let nl = '\n';
    if (rest[0] === '-n') {
      rest = rest.slice(1);
      nl = '';
    }
    if (rest.some((a) => /^-[neE]+$/.test(a) && rest.indexOf(a) === 0) || rest.some((a) => /\\/.test(a))) return undefined; // escapes (xpg_echo, -e)
    text = rest.join(' ') + nl;
  } else {
    if (!args.length || /^-/.test(args[0]!)) return undefined;
    const fmt = args[0]!;
    if (/%(?!s|%)/.test(fmt.replace(/%%/g, '')) || /\\(?![nt0\\])/.test(fmt)) return undefined;
    const esc = (s: string) => s.replace(/\\(.)/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch === 't' ? '\t' : ch === '0' ? '\0' : ch));
    const rest = args.slice(1);
    const per = (fmt.match(/%s/g) ?? []).length;
    text = '';
    let k = 0;
    do {
      text += esc(fmt).replace(/%%|%s/g, (m) => (m === '%%' ? '%' : (rest[k++] ?? '')));
    } while (per > 0 && k < rest.length);
  }
  // xargs's own reading
  let delim: string | undefined;
  for (let k = 0; k < xargsHead.length; k++) {
    const a = xargsHead[k]!;
    if (a === '-0' || a === '--null' || /^-[A-Za-z]*0/.test(a)) delim = '\0';
    else if (a === '-d' || a === '--delimiter') delim = xargsHead[k + 1];
    else if (/^--delimiter=/.test(a)) delim = a.slice(12);
    else if (/^-d./.test(a)) delim = a.slice(2);
  }
  if (delim !== undefined) {
    const d = delim === '\\n' ? '\n' : delim === '\\t' ? '\t' : delim === '\\0' ? '\0' : delim;
    if (d.length !== 1) return undefined;
    return text.split(d).filter((w, k, all) => w !== '' || k < all.length - 1).filter((w) => w !== '');
  }
  if (/['"\\]/.test(text)) return undefined;
  return text.split(/[ \t\n]+/).filter(Boolean);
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
/**
 * T347 round 3: the directory relative targets are resolved in when the working directory is unknown: deep enough under
 * UNKNOWN_CWD that a target climbing out with `..` (`cd $(x); rm ../tests/a`) still lands under it (it used to resolve
 * to /tests/a, outside the unknown marker, and was dropped).
 */
export const UNKNOWN_DIR = UNKNOWN_CWD + '/_'.repeat(64);
/** A target under UNKNOWN_CWD as the user should read it. */
export const unknownShown = (p: string) => p.slice(UNKNOWN_CWD.length + 1);
/** A target resolved in UNKNOWN_DIR, re-spelled relative to the unknown directory (`<unknown>/../tests/a`). */
const underUnknown = (w: ShellWrite): ShellWrite => (w.path.startsWith(`${UNKNOWN_CWD}/_/`) || w.path === UNKNOWN_DIR ? { ...w, path: `${UNKNOWN_CWD}/${path.relative(UNKNOWN_DIR, w.path) || '.'}` } : w);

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
/**
 * Final review (T472/T440): the other shell options the line may set (`shopt -s`, `bash -O`, `BASHOPTS=`, GLOBIGNORE
 * turning dotglob on): a possibility is enough, so a mention anywhere on the line (or the line whose code this is)
 * counts. nocaseglob / dotglob / globstar change what a glob matches (globNames); lastpipe keeps the last element of
 * a pipeline in this shell (scopeActions).
 */
const GLOB_OPTS = { nocase: false, dotglob: false, globstar: false, lastpipe: false };

function walkLine(command: string, cwd: string, depth = 0): { writes: ShellWrite[]; end: EndState } {
  const outer = NULLGLOB;
  const outerOpts = { ...GLOB_OPTS };
  NULLGLOB = outer || /\bnullglob\b/.test(command);
  GLOB_OPTS.nocase ||= /\bnocaseglob\b/.test(command);
  GLOB_OPTS.dotglob ||= /\bdotglob\b|\bGLOBIGNORE\b/.test(command);
  GLOB_OPTS.globstar ||= /\bglobstar\b/.test(command);
  GLOB_OPTS.lastpipe ||= /\blastpipe\b/.test(command);
  try {
    return walkLineIn(command, cwd, depth);
  } finally {
    NULLGLOB = outer;
    Object.assign(GLOB_OPTS, outerOpts);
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
  /** T475: per if/case (by its entry), the directories its earlier branches ended in. */
  const forked = new Map<number, string[]>();
  const snap = (): State => ({ dir, unknown, alt: [...alt], pendingAlt: [...pendingAlt], stack: [...stack], stackKnown });
  const scopes = scopeActions(n, command, GLOB_OPTS.lastpipe);
  const applyScopes = (i: number) => {
    for (const a of scopes[i] ?? []) {
      const st = snaps[a.to];
      if (!st) continue;
      if (a.kind === 'restore') ({ dir, unknown, stack, stackKnown } = { ...st, stack: [...st.stack] }), (alt = [...st.alt]), (pendingAlt = [...st.pendingAlt]);
      else if (a.kind === 'fork') {
        // T347 round 3: another branch (else/elif, the next case arm) starts where the compound started; where the
        // branches before it ended becomes possible again at the end of the compound (T475: and is not moved by a cd
        // in this branch: `if …; then cd /; else cd src; fi` ends in / or src, not /src)
        forked.set(a.to, [...new Set([...(forked.get(a.to) ?? []), dir, ...alt, ...pendingAlt])]);
        dir = st.dir;
        alt = [...new Set([...st.alt, ...st.pendingAlt])].filter((d) => d !== dir);
        pendingAlt = [];
        unknown ||= st.unknown;
        stackKnown &&= st.stackKnown && st.stack.length === stack.length;
      } else {
        // the ends of the branches before the last one (T475)
        alt = [...new Set([...alt, ...(forked.get(a.to) ?? [])])].filter((d) => d !== dir);
        forked.delete(a.to);
        // T347 round 3: a loop whose body changed directory may run it again (a relative cd moves on): unknown
        if (a.kind === 'loop' && (dir !== st.dir || alt.some((d) => !st.alt.includes(d) && d !== st.dir))) unknown = everUnknown = true;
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
      // T478 (round 3 campaign): a cd from an alternative directory fails as well when its target does not exist there
      alt = alt.flatMap((a) => {
        const t = cdTarget(a, args);
        return t === null ? [] : isDir(t) ? [t] : [t, a];
      });
      // a cd to a directory that does not exist fails: the shell stays where it was
      if (!isDir(to)) pendingAlt.push(before);
      // an absolute cd re-anchors a directory that was unknown; a relative one after an unknown stays unknown
      if (args.some((x) => path.isAbsolute(x) || x === '~' || x.startsWith('~/')) || !args.filter((x) => !x.startsWith('-')).length) unknown = false;
    }
  };
  // (round 3: up to 16 possible directories; T478 adds the failed cds of the alternatives)
  const dirsNow = () => [...new Set([dir, ...alt])].slice(0, 16);
  const innerAt = (code: string, dirs: string[], unk: boolean) => {
    if (depth >= 4) {
      out.push({ path: `${UNKNOWN_CWD}/<code nested too deep>`, op: 'write', by: 'code nested more than 4 levels deep', unknownProgram: true });
      return;
    }
    for (const d of dirs) out.push(...shellWriteTargets(code, d, depth + 1));
    if (unk) out.push(...shellWriteTargets(code, UNKNOWN_DIR, depth + 1).filter((w) => w.path.startsWith(UNKNOWN_CWD)).map(underUnknown));
  };
  const late: string[] = [];
  /** T440 (contain round): links the line makes (absolute link path → what it reaches, or null when that is unknown). */
  const links = new Map<string, string | null>();
  /** where in `out` the writes after each link begin (the link's own creation is not through it) */
  const linkAt = new Map<string, number>();
  let linksUnknown = false;
  // round 4: code only known at run time (a computed program, a shell fed by a pipe, an alias …) writes who knows what
  if (n.dynamic.length) out.push({ path: `${UNKNOWN_CWD}/<code computed at run time>`, op: 'write', by: `code only known at run time (${n.dynamic[0]})`, unknownProgram: true });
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
    // T347 round 3: under a wrapper other than command/builtin/time (`nohup cd x`, `env cd x`, `sudo cd x`) cd is an
    // external program (or fails): the shell stays where it is. `time cd x` (the keyword) does move it: a possibility.
    if ((prog === 'cd' || prog === 'pushd' || prog === 'popd') && (c.wrappers ?? []).some((w) => WRAPPER_NAMES.has(w) && !/^(?:command|builtin|time)$/.test(w))) continue;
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
      if ((c.wrappers ?? []).includes('time')) alt = [...new Set([...alt, before])].filter((d) => d !== dir);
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
    // T340 round 3: a wrapper that runs the program in another directory (`env -C DIR`, `sudo -D DIR`, `uv run
    // --directory DIR`): the program's relative targets (and its code) are there; a computed one is unknown
    let cdirs = dirsNow();
    let cunknown = unknown;
    if (c.chdir?.length) {
      const moved = cdirs.map((d) => c.chdir!.reduce<string | null>((x, t) => (x === null ? null : cdTarget(x, [t])), d));
      if (moved.some((x) => x === null)) cunknown = true;
      cdirs = [...new Set(moved.filter((x): x is string => x !== null))];
    }
    for (const d of cdirs) out.push(...targetsOf(c, d), ...xargsWrites(c, prev, d));
    // T440 (contain round): a link made on the line (ln, ln -s, link, cp -s/-l) is followed by the paths after it
    if (prog === 'ln' || prog === 'link' || ((prog === 'cp' || prog === 'gcp') && (c.rawArgv ?? c.argv).slice(1).some((a) => /^-[A-Za-z]*[sl]|^--(?:symbolic-link|link)$/.test(a)))) {
      if (cunknown) linksUnknown = true;
      for (const d of cdirs) for (const [from, to] of linksMade(c, d)) if (from === '?') linksUnknown = true; else {
          links.set(from, to);
          linkAt.set(from, out.length);
        }
    }
    // after a `cd` we cannot follow the relative targets also land under an unknown directory: policy asks for those
    if (cunknown) out.push(...[...targetsOf(c, UNKNOWN_DIR), ...xargsWrites(c, prev, UNKNOWN_DIR)].filter((w) => w.path.startsWith(UNKNOWN_CWD)).map(underUnknown));
    // T341 (fuzz): the code this command runs (`sh -c`, `eval`, `$(…)`, find -exec, a called function) runs where the
    // command runs, not where the line ends; a trap's code runs later (at exit), so in any directory the line visits
    if (c.inner?.length) {
      if (prog === 'trap') {
        late.push(...c.inner);
        // T440 final review: trap code runs at points this check does not follow (DEBUG before every command, ERR on a
        // failure, RETURN, a signal, EXIT): a cd in it leaves the directory of everything after it unknown
        // (where one run of it ends is a possibility too: `trap 'cd tests' DEBUG; rm a.test.ts` removes tests/a.test.ts)
        const moving = c.inner.filter((x) => CD_WORD.test(x));
        if (moving.length) {
          if (depth < 4) {
            const ends = dirsNow().flatMap((d) => moving.flatMap((code) => walkLine(code, d, depth + 1).end.dirs));
            alt = [...new Set([...alt, ...ends])].filter((d) => d !== dir);
            for (const d of ends) seen.add(d);
          }
          unknown = everUnknown = true;
          stackKnown = false;
        }
      }
      else {
        // T353 (fuzz): git runs a `!` alias (and other commands its settings name) at the top of the work tree
        const dirs = [...cdirs];
        if (prog === 'git') for (const d of [...dirs]) {
          const g = findGitDir(d);
          if (g && path.basename(g) === '.git') dirs.push(path.dirname(g));
        }
        for (const code of c.inner) innerAt(code, [...new Set(dirs)], cunknown);
      }
    }
    // T341 round 3: find -execdir / -okdir run their command in each found file's directory: every directory under the
    // start paths (and a start path's own parent, where it runs for the start itself); a computed start path, or more
    // directories than can be listed, leaves it unknown
    if (c.execdir?.length) {
      const { dirs, unknown: unk } = execdirDirs(c.argv, cdirs);
      for (const code of c.execdir) innerAt(code, dirs, unk || cunknown);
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
      // T440 round 3 (verify-fn3): so may eval/source behind && or || (`false && eval "cd src"; rm x` runs rm here)
      const guarded = prev?.sep === '&&' || prev?.sep === '||' || c.sep === '||';
      const before = c.call !== undefined || guarded ? dirsNow() : [];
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
  const tied = new Set(n.commands.flatMap((c) => [...(c.argv[0] === 'trap' ? [] : c.inner ?? []), ...(c.execdir ?? [])]));
  const rest = [...new Set([...late, ...[...n.shell, ...n.subst, ...n.execs].filter((x) => !tied.has(x))])];
  const all = [...new Set([...seen, dir, ...alt])].slice(0, 6);
  for (const code of rest) innerAt(code, all, everUnknown || unknown);
  // T440 (contain round): a path through a link made on the line (`ln -s tests t; rm t/a.test.ts`, `ln -s tests t; cd
  // t; rm a.test.ts`, a hard link written through) also reaches what the link points at: that target is reported too
  // (links of links followed a few times); a link whose target is computed, or made where the directory is unknown,
  // makes the paths through it unknown
  if (links.size || linksUnknown) {
    const index = new Map(out.map((w, i) => [w, i] as const));
    let todo = out.filter((w) => !w.path.startsWith(UNKNOWN_CWD));
    for (let round = 0; round < 4 && todo.length; round++) {
      const next: ShellWrite[] = [];
      for (const w of todo) {
        for (const [from, to] of links) {
          if (w.path !== from && !w.path.startsWith(from + '/')) continue;
          // (only writes after the link was made: making it, or a write before it, does not go through it)
          if ((index.get(w) ?? Infinity) < (linkAt.get(from) ?? 0)) continue;
          const v: ShellWrite = to === null ? { path: `${UNKNOWN_CWD}/<through the link ${path.basename(from)}>`, op: w.op === 'maybe' ? 'maybe' : 'write', by: `${w.by} through a link made on the line` } : { ...w, path: to + w.path.slice(from.length), by: `${w.by} (through the link ${path.basename(from)})` };
          next.push(v);
        }
      }
      out.push(...next);
      todo = next.filter((w) => !w.path.startsWith(UNKNOWN_CWD));
    }
    if (linksUnknown) out.push({ path: `${UNKNOWN_CWD}/<a link made where the directory is unknown>`, op: 'write', by: 'ln (a link made where the directory is only known at run time)' });
  }
  return { writes: out, end: endState };
}

/** T440 (contain round): the links an ln / link / cp -s / cp -l command makes in `cwd`: link path → target (null: unknown). */
function linksMade(c: SimpleCommand, cwd: string): [string, string | null][] {
  const raw = (c.rawArgv?.length ? c.rawArgv : c.argv).slice(1);
  const prog = c.argv[0];
  let symbolic = prog === 'cp' || prog === 'gcp' ? raw.some((a) => /^-[A-Za-z]*s|^--symbolic-link$/.test(a)) : false;
  let relative = false;
  let noTargetDir = false;
  let targetDir: string | undefined;
  const ops: string[] = [];
  for (let k = 0; k < raw.length; k++) {
    const a = raw[k]!;
    if (a === '--') {
      ops.push(...raw.slice(k + 1));
      break;
    }
    if (/^--target-directory=/.test(a)) targetDir = a.slice(a.indexOf('=') + 1);
    else if (a === '--target-directory' || a === '-t') targetDir = raw[++k];
    else if (a === '--suffix' || a === '-S') k++;
    else if (a === '--symbolic') symbolic = true;
    else if (a === '--relative') relative = true;
    else if (a === '--no-target-directory') noTargetDir = true;
    else if (/^-[A-Za-z]+$/.test(a) && prog !== 'link') {
      if (a.includes('t')) targetDir = a.slice(a.indexOf('t') + 1) || raw[++k];
      if (prog === 'ln' && a.includes('s')) symbolic = true;
      if (a.includes('r') && prog === 'ln') relative = true;
      if (a.includes('T')) noTargetDir = true;
    } else if (!a.startsWith('-') || a === '-') ops.push(a);
  }
  const computed = (x: string) => /[$`*?[{]/.test(x);
  const out: [string, string | null][] = [];
  const one = (target: string, link: string) => {
    const linkAbs = path.resolve(cwd, expandHome(link));
    if (computed(target) || computed(link)) return void out.push([computed(link) ? '?' : linkAbs, null]);
    out.push([linkAbs, symbolic && !relative ? path.resolve(path.dirname(linkAbs), target) : path.resolve(cwd, expandHome(target))]);
  };
  if (targetDir !== undefined) for (const t of ops) one(t, path.join(targetDir, path.basename(t)));
  else if (ops.length === 1) one(ops[0]!, path.basename(ops[0]!));
  else if (ops.length === 2) {
    const [t, l] = ops as [string, string];
    one(t, !noTargetDir && isDir(path.resolve(cwd, expandHome(l))) ? path.join(l, path.basename(t)) : l);
  } else if (ops.length > 2) for (const t of ops.slice(0, -1)) one(t, path.join(ops[ops.length - 1]!, path.basename(t)));
  return out;
}

/** The start paths of a find command line (canonical argv; options -H/-L/-P/-D/-O skipped), '.' when none. */
function findStarts(argv: string[]): string[] {
  const args = argv.slice(1);
  let k = 0;
  while (k < args.length && /^-[HLP]$|^-[DO]/.test(args[k]!)) k += /^-[DO]$/.test(args[k]!) ? 2 : 1;
  const starts: string[] = [];
  for (; k < args.length && !/^[-(!]/.test(args[k]!); k++) starts.push(args[k]!);
  return starts.length ? starts : ['.'];
}

/** T341 round 3: the directories find -execdir may run its command in, from each of `cwds`. */
function execdirDirs(argv: string[], cwds: string[]): { dirs: string[]; unknown: boolean } {
  const MAX = 128;
  const out = new Set<string>();
  let unknown = false;
  for (const cwd of cwds) {
    for (const s0 of findStarts(argv).flatMap((s) => braceExpand(s))) {
      const s = expandHome(s0);
      if (computedTarget(s)) {
        unknown = true;
        continue;
      }
      const start = path.resolve(cwd, s);
      out.add(path.dirname(start));
      // breadth first, bounded
      const queue = [start];
      while (queue.length && out.size <= MAX) {
        const d = queue.shift()!;
        if (!isDir(d)) continue;
        out.add(d);
        let names: fs.Dirent[] = [];
        try {
          names = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const e of names) if (e.isDirectory()) queue.push(path.join(d, e.name));
      }
      if (queue.length || out.size > MAX) unknown = true;
    }
  }
  return { dirs: [...out].slice(0, MAX), unknown };
}

/** A word that changes the shell's directory (cd, pushd, popd), for code run in this shell. */
const CD_WORD = /(?:^|[\s;&|(){}`'"\\])(?:cd|pushd|popd)(?=$|[\s;&|()'"])/;
/** The end directory of a line is unknown when its code is only known at run time. */
const everUnknownAtEnd = (n: { dynamic: string[] }) => n.dynamic.length > 0;
