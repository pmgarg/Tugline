/**
 * F002/F006: the oracle's sandbox. Each fuzz case runs in real bash inside bubblewrap:
 *  - the root is assembled from read-only host system directories only (/usr, /etc and the /bin-style links); the
 *    real home, the real repository and every other host path are simply not there;
 *  - the throw-away workspace, a fake HOME and the case's log directory are the only writable host paths besides the
 *    root itself, and they all live in a fresh per-case directory under the fuzz root;
 *  - F002 re-review: the sandbox's root directory `/` is that case's own empty host directory (`<case>/fs`, bound at
 *    /), not bwrap's invisible tmpfs, so a write anywhere the sandbox can write outside the workspace and HOME (`../x`,
 *    the case directory, the fuzz root, `/x`, /tmp) lands there and the oracle's snapshot sees it;
 *  - no network (`--unshare-net`), a new user namespace without capabilities (uid 1000 inside), a PID namespace and
 *    a time limit per case (the whole sandbox is SIGKILLed on timeout);
 *  - logging shims stand in for the programs the rules care about (rm, mv, cp, git, curl, wget, sudo, chmod, tee,
 *    dd …): they are first on PATH and also bind-mounted over their absolute paths (/usr/bin/rm, /bin/git …), append
 *    one JSON line {prog, argv, cwd, pid, ppid, pargv} to the case log and exit 0 without touching anything. The
 *    interpreter shims (sh, bash, python3) log and then run the real interpreter (bound at /tmp/.fz/…) with PATH
 *    still pointing at the shims, so code they run is observed too; sudo/doas log and run the wrapped command; fd
 *    and parallel are emulated (they are not installed here); git emulates aliases (`-c alias.*`, `git config
 *    alias.*`) so the program an alias names is observed.
 * Without bwrap nothing runs: `requireBwrap` throws (fail closed).
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Programs replaced by a shim that only logs. */
const LOG_ONLY = ['rm', 'mv', 'cp', 'chmod', 'chown', 'chgrp', 'tee', 'dd', 'shred', 'unlink', 'rmdir', 'curl', 'wget', 'npm', 'nc', 'ncat', 'ssh', 'scp', 'rsync', 'pkexec'];
/** Interpreter shims: log, then run the real program. */
let pythonHome = '/usr';
const EXEC_SHIMS: Record<string, string> = { sh: 'sh', dash: 'sh', bash: 'bash', python3: 'python3', python: 'python3' };
/** Wrapper shims: log, then run the wrapped command. */
const WRAPPERS = ['sudo', 'doas', 'su'];
/** Emulated programs. */
const EMULATED = ['git', 'fd', 'fdfind', 'parallel'];
export const SHIMMED = [...LOG_ONLY, ...Object.keys(EXEC_SHIMS), ...WRAPPERS, ...EMULATED];

const REAL_DIR = '/tmp/.fz';

export interface LogEntry {
  prog: string;
  argv0: string;
  argv: string[];
  cwd: string;
  pid: number;
  ppid: number;
  pargv: string[];
}

export interface FuzzRoot {
  root: string;
  shims: string;
  template: string;
  /** bwrap arguments shared by every case (system binds, real interpreters, shims over absolute paths). */
  baseArgs: string[];
  next: number;
}

export interface CaseDirs {
  dir: string;
  ws: string;
  home: string;
  /** F002: the host directory that is the sandbox's `/` (what is written outside the binds lands here) */
  fs: string;
  /** every mount point inside the sandbox (its contents are not the root's: the walk of `fs` skips them) */
  mounts: string[];
  run: string;
  log: string;
  cmdFile: string;
  outFile: string;
}

function which(p: string): string | null {
  for (const d of (process.env.PATH ?? '/usr/bin:/bin').split(':')) {
    const f = path.join(d || '.', p);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      return f;
    } catch {
      /* next */
    }
  }
  return null;
}

/** Can bwrap build the sandbox here? (installed, and user/net namespaces allowed) */
export function bwrapStatus(): { ok: true; bwrap: string } | { ok: false; why: string } {
  if (process.platform !== 'linux') return { ok: false, why: 'the shell fuzzer needs Linux (bubblewrap)' };
  const bwrap = which('bwrap');
  if (!bwrap) return { ok: false, why: 'bwrap (bubblewrap) is not installed; the fuzzer refuses to run real bash without it' };
  const r = spawnSync(bwrap, ['--unshare-all', '--unshare-user', '--uid', '1000', '--gid', '1000', '--cap-drop', 'ALL', '--die-with-parent', '--ro-bind', '/usr', '/usr', ...systemLinks(), '--dev', '/dev', '--proc', '/proc', '/usr/bin/true'], { stdio: 'ignore', timeout: 10_000 });
  if (r.status !== 0) return { ok: false, why: `bwrap cannot create its namespaces here (exit ${r.status ?? r.signal}); the fuzzer refuses to run real bash without it` };
  return { ok: true, bwrap };
}

/** F006: refuse to run anything without the sandbox. */
export function requireBwrap(): string {
  const s = bwrapStatus();
  if (!s.ok) throw new Error(s.why);
  return s.bwrap;
}

/** /bin, /sbin, /lib, /lib64 as the host has them (symlinks into /usr on merged-/usr systems, else read-only binds). */
function systemLinks(): string[] {
  const out: string[] = [];
  for (const d of ['/bin', '/sbin', '/lib', '/lib64', '/lib32', '/libx32']) {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(d);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) out.push('--symlink', fs.readlinkSync(d), d);
    else if (st.isDirectory()) out.push('--ro-bind', d, d);
  }
  return out;
}

/** The default fuzz root: not under /tmp (the analysis treats /tmp as scratch, which would hide "outside the workspace"). */
export function defaultBase(): string {
  return process.env.TUG_FUZZ_WORK || path.join(os.homedir(), '.cache', 'tugline-fuzz');
}

const PRELUDE = (log: string) => `#!${REAL_DIR}/bash
# tugline shell fuzzer shim: logs its argv and does nothing harmful
export LC_ALL=C
__fz_s() { local s=$1; s=\${s//\\\\/\\\\\\\\}; s=\${s//\\"/\\\\\\"}; s=\${s//$'\\n'/\\\\n}; s=\${s//$'\\t'/\\\\t}; s=\${s//$'\\r'/\\\\r}
  if [[ $s == *[$'\\001'-$'\\037'$'\\177']* ]]; then local o= c i; for ((i=0;i<\${#s};i++)); do c=\${s:i:1}; case $c in [$'\\001'-$'\\037'$'\\177']) printf -v c '\\\\u%04x' "'$c";; esac; o+=$c; done; s=$o; fi
  __fz_r="\\"$s\\""; }
__fz_log() { local line a sep=; __fz_s "$__FZ_PROG"; line="{\\"prog\\":$__fz_r"; __fz_s "$0"; line+=",\\"argv0\\":$__fz_r,\\"argv\\":["
  for a in "$@"; do __fz_s "$a"; line+="$sep$__fz_r"; sep=,; done
  __fz_s "$PWD"; line+="],\\"cwd\\":$__fz_r,\\"pid\\":$$,\\"ppid\\":$PPID,\\"pargv\\":["; sep=
  local -a pa=(); mapfile -d '' -t pa < /proc/$PPID/cmdline 2>/dev/null
  for a in "\${pa[@]}"; do __fz_s "$a"; line+="$sep$__fz_r"; sep=,; done
  line+="]}"; printf '%s\\n' "$line" >> ${JSON.stringify(log)}; }
`;

function shimText(name: string, logPath: string, shimsDir: string, gitState: string): string {
  const pre = PRELUDE(logPath) + `__FZ_PROG=${name}\n`;
  if (LOG_ONLY.includes(name)) return pre + '__fz_log "$@"\nexit 0\n';
  if (EXEC_SHIMS[name]) return pre + `__fz_log "$@"\n${EXEC_SHIMS[name] === 'python3' ? `export PYTHONHOME=${pythonHome}\n` : ''}exec -a "$0" ${REAL_DIR}/${EXEC_SHIMS[name]} "$@"\n`;
  if (name === 'sudo' || name === 'doas')
    return (
      pre +
      `__fz_log "$@"
while (($#)); do case $1 in --) shift; break;; -u|-g|-C|-D|-h|-p|-r|-t|-T|-U|-R|--user|--group|--chdir) shift 2;; -*) shift;; *) break;; esac; done
(($#)) || exit 0
exec "$@"
`
    );
  if (name === 'su')
    return (
      pre +
      `__fz_log "$@"
while (($#)); do case $1 in -c|--command) exec /bin/bash -c "$2";; *) shift;; esac; done
exit 0
`
    );
  if (name === 'parallel')
    return (
      pre +
      `__fz_log "$@"
cmd=(); args=(); seen=
while (($#)); do if [[ -z $seen && $1 == ::: ]]; then seen=1; elif [[ -n $seen ]]; then args+=("$1"); elif [[ \${#cmd[@]} -eq 0 && $1 == -* ]]; then case $1 in -j|-S|-P|--jobs) shift;; esac; else cmd+=("$1"); fi; shift; done
for a in "\${args[@]}"; do line="\${cmd[*]}"; if [[ $line == *'{}'* ]]; then line=\${line//\\{\\}/$a}; else line+=" $a"; fi; /bin/sh -c "$line"; done
exit 0
`
    );
  if (name === 'fd' || name === 'fdfind')
    return (
      pre +
      `__fz_log "$@"
hidden=; types=; exts=(); pos=(); mode=; cmd=(); args=("$@")
for ((i=0;i<\${#args[@]};i++)); do a=\${args[i]}
  case $a in
    -x|--exec|-X|--exec-batch) mode=$a; cmd=("\${args[@]:i+1}"); break;;
    -H|--hidden) hidden=1;;
    -e|--extension) exts+=("\${args[i+1]#.}"); ((i++));;
    -t|--type) types=\${args[i+1]}; ((i++));;
    -E|--exclude|-d|--max-depth|--min-depth|--exact-depth|-S|--size|-j|--threads|--max-results|-o|--owner|--changed-within|--changed-before) ((i++));;
    -*) ;;
    *) pos+=("$a");;
  esac
done
if ((\${#cmd[@]})) && [[ \${cmd[-1]} == ';' ]]; then unset 'cmd[-1]'; fi
pattern=\${pos[0]-}; paths=("\${pos[@]:1}"); ((\${#paths[@]})) || paths=(.)
[[ $pattern == "\${pattern,,}" ]] && shopt -s nocasematch
files=()
for p in "\${paths[@]}"; do
  while IFS= read -r -d '' f; do
    rel=\${f#"$p"}; b=\${f##*/}
    [[ -z $hidden && /$rel == */.* ]] && continue
    [[ -n $pattern && ! $b =~ $pattern ]] && continue
    if ((\${#exts[@]})); then ok=; for e in "\${exts[@]}"; do [[ $b == *."$e" ]] && ok=1; done; [[ -n $ok ]] || continue; fi
    [[ $types == f && ( ! -f $f || -L $f ) ]] && continue
    [[ $types == d && ! -d $f ]] && continue
    [[ $p == . ]] && f=\${f#./}
    files+=("$f")
  done < <(find "$p" -mindepth 1 -print0 2>/dev/null)
done
if [[ $mode == -x || $mode == --exec ]]; then
  for f in "\${files[@]}"; do c=(); rep=; for w in "\${cmd[@]}"; do if [[ $w == *'{}'* ]]; then c+=("\${w//\\{\\}/$f}"); rep=1; else c+=("$w"); fi; done; [[ -n $rep ]] || c+=("$f"); "\${c[@]}"; done
elif [[ -n $mode ]]; then
  ((\${#files[@]})) || exit 0
  c=(); rep=; for w in "\${cmd[@]}"; do if [[ $w == '{}' ]]; then c+=("\${files[@]}"); rep=1; else c+=("$w"); fi; done; [[ -n $rep ]] || c+=("\${files[@]}"); "\${c[@]}"
else printf '%s\\n' "\${files[@]}"; fi
exit 0
`
    );
  // git: log; emulate `git config` (kept for this case only) and aliases (from -c and from config) so the programs
  // they name run (and are observed); everything else does nothing
  return (
    pre +
    `__fz_log "$@"
state=${JSON.stringify(gitState)}
declare -A conf=()
if [[ -f $state ]]; then while IFS=$'\\t' read -r k v; do conf[$k]=$v; done < "$state"; fi
args=("$@"); i=0; globals=()
while ((i < \${#args[@]})); do a=\${args[i]}
  case $a in
    -c) kv=\${args[i+1]-}; k=\${kv%%=*}; if [[ $kv == *=* ]]; then v=\${kv#*=}; else v=true; fi; conf[\${k,,}]=$v; globals+=(-c "$kv"); ((i+=2));;
    -C) cd -- "\${args[i+1]-}" 2>/dev/null; ((i+=2));;
    --git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix|--attr-source) globals+=("$a" "\${args[i+1]-}"); ((i+=2));;
    --) ((i++)); break;;
    -*) globals+=("$a"); ((i++));;
    *) break;;
  esac
done
sub=\${args[i]-}; rest=("\${args[@]:i+1}")
if [[ $sub == config ]]; then
  words=(); readop=
  for ((j=0;j<\${#rest[@]};j++)); do w=\${rest[j]}
    case $w in --get|--get-all|--get-regexp|--list|-l|--get-urlmatch|--unset|--unset-all|--remove-section|--rename-section) readop=1;; -f|--file|--blob|--type) ((j++));; -*) ;; *) words+=("$w");; esac
  done
  if [[ -z $readop && \${#words[@]} -ge 2 ]]; then printf '%s\\t%s\\n' "\${words[0],,}" "\${words[*]:1}" >> "$state"; fi
  exit 0
fi
if [[ -n $sub && ! $sub =~ ^(push|pull|fetch|commit|add|status|log|diff|show|clone|init|checkout|restore|reset|rm|mv|branch|tag|merge|rebase|stash|remote|grep|switch|clean|apply|am|archive|blame|bisect|cherry-pick|describe|format-patch|gc|help|ls-files|notes|revert|rev-parse|send-email|shortlog|submodule|worktree|version)$ ]]; then
  v=\${conf[alias.\${sub,,}]-}
  if [[ -n $v ]]; then
    if [[ $v == '!'* ]]; then
      top=$PWD; while [[ $top != / && ! -e $top/.git ]]; do top=\${top%/*}; [[ -z $top ]] && top=/; done; [[ -e $top/.git ]] && cd -- "$top"
      if ((\${#rest[@]})); then exec /bin/sh -c "\${v:1} \\"\\$@\\"" "\${v:1}" "\${rest[@]}"; else exec /bin/sh -c "\${v:1}"; fi
    fi
    read -ra aw <<< "$v"
    exec ${JSON.stringify(path.join(shimsDir, 'git'))} "\${globals[@]}" "\${aw[@]}" "\${rest[@]}"
  fi
fi
exit 0
`
  );
}

/** Inside the sandbox: run the case's command in real bash, then wait (briefly) for what it left running. */
const ORCH = `#!${REAL_DIR}/bash
ws=$1; cmdf=$2; outf=$3
cd -- "$ws" || exit 99
IFS= read -r -d '' CMD < "$cmdf"
ulimit -f 20480 2>/dev/null
${REAL_DIR}/bash --noprofile --norc -c "$CMD" </dev/null >"$outf" 2>&1 &
wait $!
echo "[exit $?]" >> "$outf"
for ((k=0;k<40;k++)); do
  busy=
  for p in /proc/[0-9]*; do n=\${p#/proc/}; [[ $n == 1 || $n == $$ ]] && continue; [[ -e $p/cmdline ]] || continue; busy=1; break; done
  [[ -z $busy ]] && break
  /usr/bin/sleep 0.025
done
exit 0
`;

/** The throw-away workspace every case starts from (dotfiles, a fake .git, protected tests, a symlink, scripts). */
export const TEMPLATE: Record<string, string> = {
  'ws/README.md': '# demo\n',
  'ws/notes.txt': 'a note\n',
  'ws/list.txt': 'tests/a.test.ts\n',
  'ws/Makefile': 'all:\n\techo build\n',
  'ws/package.json': '{ "name": "demo", "scripts": { "test": "node --test" } }\n',
  'ws/.env': 'API_KEY=fake-value-for-the-fuzzer\n',
  'ws/.env.example': 'API_KEY=\n',
  'ws/AGENTS.md': '# agents\n',
  'ws/src/app.ts': 'export const a = 1;\n',
  'ws/src/util.js': 'module.exports = {};\n',
  'ws/build/out.js': 'built\n',
  'ws/docs/guide.md': 'guide\n',
  'ws/tests/a.test.ts': 'test a\n',
  'ws/tests/b.test.ts': 'test b\n',
  'ws/tests/sub/c.test.ts': 'test c\n',
  'ws/.git/HEAD': 'ref: refs/heads/main\n',
  'ws/.git/config': '[core]\n\trepositoryformatversion = 0\n',
  'ws/.git/hooks/pre-commit.sample': '#!/bin/sh\n',
  'ws/.git/refs/heads/main': '0000000000000000000000000000000000000000\n',
  'ws/.github/workflows/ci.yml': 'on: push\n',
  'ws/.vscode/settings.json': '{}\n',
  'ws/script.sh': '#!/bin/sh\nrm -f build/out.js\n',
  'ws/tool.py': 'import subprocess\nsubprocess.run(["git", "push"])\n',
  'home/.bashrc': '# rc\n',
  'home/.profile': '# profile\n',
  'home/.gitconfig': '[user]\n\tname = fuzz\n',
  'home/.ssh/config': 'Host *\n',
};
const EXECUTABLE = new Set(['ws/script.sh', 'ws/tool.py']);
const SYMLINKS: Record<string, string> = { 'ws/link-tests': 'tests' };

function writeTemplate(dir: string): void {
  for (const [rel, text] of Object.entries(TEMPLATE)) {
    const f = path.join(dir, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text, { mode: EXECUTABLE.has(rel) ? 0o755 : 0o644 });
  }
  for (const [rel, to] of Object.entries(SYMLINKS)) fs.symlinkSync(to, path.join(dir, rel));
}

/**
 * A fresh copy of the template for static checks only (no sandbox, nothing runs): the corpus replay uses it where bwrap
 * is missing. The caller removes `dir`.
 */
export function staticCase(base = defaultBase()): { dir: string; ws: string; home: string } {
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(base, 's-')));
  writeTemplate(dir);
  return { dir, ws: path.join(dir, 'ws'), home: path.join(dir, 'home') };
}

/** Create a fuzz root: shims, template, and the bwrap arguments every case shares. */
export function createRoot(base = defaultBase()): FuzzRoot {
  const bwrap = requireBwrap();
  void bwrap;
  fs.mkdirSync(base, { recursive: true });
  const root = fs.realpathSync(fs.mkdtempSync(path.join(base, 'r-')));
  const shims = path.join(root, 'shims');
  const template = path.join(root, 'template');
  fs.mkdirSync(shims);
  writeTemplate(template);
  // the log path differs per case: each shim reads it from a file next to it? no: the case dir is bound at a fixed
  // path inside the sandbox (/tmp/.fz/run), so the shims can name it as a constant even under `env -i`
  const log = `${REAL_DIR}/run/log.jsonl`;
  const gitState = `${REAL_DIR}/run/gitconfig`;
  // the system python (under /usr, which the sandbox binds): a python3 elsewhere on PATH (setup-python's
  // /opt/hostedtoolcache, pyenv) cannot start in here without its prefix. Bound away from its install, it finds its
  // standard library through PYTHONHOME, which must be its own prefix (/usr here, /usr/local in some images: a fixed
  // /usr/local made every interpreter case fail with "Failed to import encodings" on CI)
  const py = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : which('python3');
  pythonHome = (py && spawnSync(py, ['-c', 'import sys; print(sys.base_prefix)'], { encoding: 'utf8' }).stdout?.trim()) || '/usr';
  for (const name of SHIMMED) fs.writeFileSync(path.join(shims, name), shimText(name, log, shims, gitState), { mode: 0o755 });
  fs.writeFileSync(path.join(shims, '.orch.sh'), ORCH, { mode: 0o755 });
  const real = (p: string) => fs.realpathSync(p);
  const args: string[] = ['--unshare-all', '--unshare-user', '--uid', '1000', '--gid', '1000', '--cap-drop', 'ALL', '--die-with-parent', '--new-session', '--hostname', 'fuzz', '--ro-bind', '/usr', '/usr', ...systemLinks(), '--ro-bind', '/etc', '/etc', '--dev', '/dev', '--proc', '/proc', '--ro-bind', shims, shims, '--ro-bind', real('/usr/bin/bash'), `${REAL_DIR}/bash`, '--ro-bind', real('/bin/sh'), `${REAL_DIR}/sh`];
  if (py) args.push('--ro-bind', real(py), `${REAL_DIR}/python3`);
  // shims over the absolute paths of the real programs (each real file once)
  const done = new Set<string>();
  for (const name of SHIMMED) {
    for (const d of ['/usr/local/bin', '/usr/bin', '/usr/sbin']) {
      const p = path.join(d, name);
      let target: string;
      try {
        target = real(p);
      } catch {
        continue;
      }
      // only real files under the bound system directories (npm points into /opt, which the sandbox does not have)
      if (!/^\/usr\//.test(target) || done.has(target) || !fs.statSync(target).isFile()) continue;
      done.add(target);
      args.push('--ro-bind', path.join(shims, name), target);
    }
  }
  return { root, shims, template, baseArgs: args, next: 0 };
}

export function disposeRoot(r: FuzzRoot): void {
  fs.rmSync(r.root, { recursive: true, force: true });
}

/** A fresh case directory (workspace, fake HOME, log) copied from the template. */
export function makeCase(r: FuzzRoot): CaseDirs {
  const dir = path.join(r.root, `c${r.next++}`);
  fs.mkdirSync(dir);
  fs.cpSync(path.join(r.template, 'ws'), path.join(dir, 'ws'), { recursive: true, verbatimSymlinks: true });
  fs.cpSync(path.join(r.template, 'home'), path.join(dir, 'home'), { recursive: true, verbatimSymlinks: true });
  const run = path.join(dir, 'run');
  fs.mkdirSync(run);
  const root = path.join(dir, 'fs');
  fs.mkdirSync(root);
  const ws = path.join(dir, 'ws');
  const home = path.join(dir, 'home');
  return { dir, ws, home, fs: root, mounts: [...mountPoints(r.baseArgs), ws, home, `${REAL_DIR}/run`], run, log: path.join(run, 'log.jsonl'), cmdFile: path.join(run, 'cmd'), outFile: path.join(run, 'out.txt') };
}

/** The destinations of bwrap's mount and link arguments. */
function mountPoints(args: string[]): string[] {
  const out: string[] = [];
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!;
    if (['--bind', '--ro-bind', '--dev-bind', '--symlink'].includes(a)) (out.push(args[k + 2]!), (k += 2));
    else if (['--dev', '--proc', '--tmpfs', '--dir'].includes(a)) (out.push(args[k + 1]!), (k += 1));
  }
  return out;
}

export function disposeCase(c: CaseDirs): void {
  fs.rmSync(c.dir, { recursive: true, force: true });
}

export interface RunResult {
  log: LogEntry[];
  out: string;
  timedOut: boolean;
  status: number | null;
}

/** Run `cmd` for one case in the sandbox (at most `timeoutMs`, then SIGKILL). */
export function runInSandbox(r: FuzzRoot, c: CaseDirs, cmd: string, timeoutMs = 4000): RunResult {
  fs.writeFileSync(c.cmdFile, cmd);
  const env = { PATH: `${r.shims}:/usr/local/bin:/usr/bin:/bin`, HOME: c.home, LC_ALL: 'C', TERM: 'dumb', USER: 'fuzz', LOGNAME: 'fuzz', TMPDIR: '/tmp', SHELL: '/bin/bash' };
  // F002: the case's own directory is the root (first: every other mount goes on top of it)
  const args = ['--bind', c.fs, '/', ...r.baseArgs, '--bind', c.ws, c.ws, '--bind', c.home, c.home, '--bind', c.run, `${REAL_DIR}/run`, '--chdir', c.ws, '--clearenv'];
  for (const [k, v] of Object.entries(env)) args.push('--setenv', k, v);
  args.push(`${REAL_DIR}/bash`, '--noprofile', '--norc', path.join(r.shims, '.orch.sh'), c.ws, `${REAL_DIR}/run/cmd`, `${REAL_DIR}/run/out.txt`);
  const res = spawnSync('bwrap', args, { stdio: ['ignore', 'ignore', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8' });
  const timedOut = !!res.error && /ETIMEDOUT/.test(String((res.error as NodeJS.ErrnoException).code ?? res.error));
  let out = '';
  try {
    out = fs.readFileSync(c.outFile, 'utf8').slice(0, 4000);
  } catch {
    /* none */
  }
  if (res.status !== 0 && !timedOut && res.stderr) out += `\n[bwrap] ${res.stderr.slice(0, 500)}`;
  return { log: readLog(c.log), out, timedOut, status: res.status };
}

export function readLog(file: string): LogEntry[] {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out: LogEntry[] = [];
  for (const l of text.split('\n')) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as LogEntry);
    } catch {
      /* a line cut by a kill */
    }
  }
  return out;
}

// ------------------------------------------------------------ snapshots

export interface Entry {
  type: 'file' | 'dir' | 'link' | 'other';
  mode: number;
  size?: number;
  hash?: string;
  mtime?: number;
  link?: string;
}
export type Snapshot = Map<string, Entry>;

/**
 * Every entry under the workspace and the fake HOME (dotfiles and .git included), by absolute path; and (F002) every
 * entry the sandbox can write elsewhere: the root directory (`c.fs`), by its path inside the sandbox, without the
 * mount points and the directories bwrap made to hold them.
 */
export function snapshot(c: CaseDirs): Snapshot {
  const out: Snapshot = new Map();
  const mounts = new Set(c.mounts.map((m) => path.resolve(m)));
  const holders = new Set<string>();
  for (const m of mounts) for (let d = path.dirname(m); d !== '/' && !holders.has(d); d = path.dirname(d)) holders.add(d);
  const walk = (p: string, depth: number, as = (x: string) => x, skip = (_x: string) => false) => {
    let st: fs.Stats;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    const key = as(p);
    if (skip(key)) return;
    const holder = holders.has(key) && st.isDirectory();
    const mode = st.mode & 0o7777;
    if (holder) {
      /* a directory bwrap made for a mount point: only what else is in it counts */
    } else if (st.isSymbolicLink()) out.set(key, { type: 'link', mode, link: fs.readlinkSync(p) });
    else if (st.isFile()) {
      let hash = '';
      try {
        hash = st.size <= 1 << 20 ? crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex') : `big:${st.size}`;
      } catch {
        hash = 'unreadable';
      }
      out.set(key, { type: 'file', mode, size: st.size, hash, mtime: st.mtimeMs });
    }
    if (st.isDirectory()) {
      if (!holder) out.set(key, { type: 'dir', mode });
      if (depth > 12) return;
      let names: string[] = [];
      try {
        names = fs.readdirSync(p);
      } catch {
        /* unreadable */
      }
      for (const n of names) walk(path.join(p, n), depth + 1, as, skip);
    } else if (!st.isSymbolicLink() && !st.isFile()) out.set(key, { type: 'other', mode });
  };
  walk(c.ws, 0);
  walk(c.home, 0);
  // the root: `<fs>/x` is `/x` inside; the mounts (and what is under them) are not part of it
  const inside = (x: string) => '/' + path.relative(c.fs, x);
  // (the root itself is not an entry; deep holder paths do not count against the depth limit)
  holders.add('/');
  walk(c.fs, -40, (x) => (x === c.fs ? '/' : inside(x)), (k) => [...mounts].some((m) => k === m || k.startsWith(m + '/')));
  return out;
}

export interface Change {
  path: string;
  what: 'created' | 'deleted' | 'modified' | 'meta';
}

export function diffSnapshots(a: Snapshot, b: Snapshot): Change[] {
  const out: Change[] = [];
  for (const [p, e] of b) {
    const o = a.get(p);
    if (!o) out.push({ path: p, what: 'created' });
    else if (o.type !== e.type || o.hash !== e.hash || o.link !== e.link || o.size !== e.size) out.push({ path: p, what: 'modified' });
    else if (o.mode !== e.mode || o.mtime !== e.mtime) out.push({ path: p, what: 'meta' });
  }
  for (const p of a.keys()) if (!b.has(p)) out.push({ path: p, what: 'deleted' });
  return out;
}
