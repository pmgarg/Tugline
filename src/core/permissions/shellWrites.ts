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
import { normalizeCommand, type SimpleCommand } from '../approver/normalize.js';

export interface ShellWrite {
  /** Absolute path (lexically resolved against the command's cwd; symlinks are resolved by the caller). */
  path: string;
  /** write: content or metadata changes; remove: the path (and everything under it) goes away. */
  op: 'write' | 'remove';
  /** The program or redirection that writes it, for messages. */
  by: string;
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

/** Destination files of cp/mv/install/ln: `dest/basename(src)` when dest is an existing directory. */
function intoDest(cwd: string, srcs: string[], dest: string, forceDir: boolean): string[] {
  const d = path.resolve(cwd, dest);
  if (forceDir || isDir(d) || dest.endsWith('/')) return srcs.length ? srcs.map((s) => path.join(d, path.basename(s.replace(/\/+$/, '')))) : [d];
  return [d];
}

function targetsOf(c: SimpleCommand, cwd: string): ShellWrite[] {
  const out: ShellWrite[] = [];
  const add = (p: string | undefined, op: ShellWrite['op'], by: string) => {
    if (p && !/^\$|^-$/.test(p) && !/^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/.test(p)) out.push({ path: path.resolve(cwd, p), op, by });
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
    case 'perl':
    case 'ruby': {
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
  return out;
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
  const moveTo = (args: string[]) => {
    const to = cdTarget(dir, args);
    if (to === null) unknown = true;
    else {
      dir = to;
      // an absolute cd re-anchors a directory that was unknown; a relative one after an unknown stays unknown
      if (args.some((x) => path.isAbsolute(x) || x === '~' || x.startsWith('~/')) || !args.filter((x) => !x.startsWith('-')).length) unknown = false;
    }
  };
  for (const c of n.commands) {
    const prog = c.argv[0];
    if (prog === 'cd') {
      moveTo(c.argv.slice(1));
      continue;
    }
    if (prog === 'pushd') {
      const args = c.argv.slice(1).filter((x) => x !== '-n');
      // `pushd` alone swaps the top two entries and `pushd +N` / `-N` rotates the stack: not followed, so unknown
      if (!args.length || /^[+-]\d+$/.test(args[0]!)) unknown = true;
      else {
        stack.push(unknown ? null : dir);
        moveTo(args);
      }
      continue;
    }
    if (prog === 'popd') {
      const back = c.argv.length === 1 && stack.length ? stack.pop() : null;
      if (back === null || back === undefined) unknown = true;
      else {
        dir = back;
        unknown = false;
      }
      continue;
    }
    out.push(...targetsOf(c, dir));
    // after a `cd` we cannot follow the relative targets also land under an unknown directory: policy asks for those
    if (unknown) out.push(...targetsOf(c, UNKNOWN_CWD).filter((w) => w.path.startsWith(UNKNOWN_CWD)));
  }
  if (depth < 4) for (const inner of [...n.shell, ...n.subst, ...n.execs]) out.push(...shellWriteTargets(inner, dir, depth + 1));
  return out;
}
