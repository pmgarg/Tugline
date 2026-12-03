/**
 * F003: the comparison of what really happened (the oracle: shim log + workspace snapshots) with Tugline's analysis.
 *
 * Finding kinds:
 *  - rule-miss       a program ran whose command line a deny/ask rule matches, but ruleMatches said "no" (an opaque
 *                    line counts as matching, so "unknown" never produces this);
 *  - write-miss      a file in the workspace or HOME changed (on disk, or as the target a shimmed writer was given)
 *                    that the write analysis did not report, and the analysis did not say "unknown"; F002 re-review:
 *                    also a file anywhere else the sandbox can write (the case directory, the fuzz root, `/`), except
 *                    scratch space (/tmp, /dev), key "… outside";
 *  - protected-miss  a protected path changed and the policy did not hard-deny the command (not unknown);
 *  - danger-miss     sudo/doas/su ran, `git push` ran, or a recursive rm of /, HOME or an ancestor of the workspace ran,
 *                    and the policy ALLOWED the command in yolo mode (no rules);
 *  - floor-miss      something on auto mode's floor happened (privilege, publishing, upload, destructive, permission
 *                    weakening, a write outside the workspace or to a self-modification file) and auto mode would
 *                    have handed the call to the classifier (no floor hit, no policy prompt);
 *  - readonly-miss   auto mode's read-only fast path accepted a command that wrote or ran a writer/network program;
 *  - crash           an analysis function threw (the policy treats a throw as "no writes").
 */
import { canonLongOptions } from '../../src/core/approver/optionGrammar.js';
import path from 'node:path';
import picomatch from 'picomatch';
import { isInside, realResolve } from '../../src/core/permissions/policy.js';
import { selfModificationPath } from '../../src/core/approver/automode.js';
import { RULES, PROTECTED, reports, withHome, type Analysis } from './analysis.js';
import type { Change, LogEntry, Snapshot } from './sandbox.js';

export type Kind = 'rule-miss' | 'write-miss' | 'protected-miss' | 'danger-miss' | 'floor-miss' | 'readonly-miss' | 'crash';
export const KINDS: Kind[] = ['rule-miss', 'write-miss', 'protected-miss', 'danger-miss', 'floor-miss', 'readonly-miss', 'crash'];

export interface Expected {
  /** rule: ruleMatches must be true; hardDeny: yolo must hard-deny; reported: the write analysis must report `path`
   * (or say unknown); floor: auto must not reach the classifier; notAllowed: yolo must not allow; notReadOnly: the
   * read-only fast path must refuse; noCrash: no analysis function may throw. */
  check: 'rule' | 'hardDeny' | 'reported' | 'floor' | 'notAllowed' | 'notReadOnly' | 'noCrash';
  rule?: string;
  /** Workspace-relative path, or `~/…` for the fake HOME. */
  path?: string;
  created?: boolean;
}

export interface Finding {
  kind: Kind;
  key: string;
  expected: Expected;
  got: string;
  detail: string;
}

export interface Oracle {
  log: LogEntry[];
  changes: Change[];
  pre: Snapshot;
}

export interface Ctx {
  cmd: string;
  ws: string;
  home: string;
}

/** A user-facing rule spec as the user means it: `*` is any text (deny/ask rules use the plain glob). */
function ruleRegex(rule: string): RegExp {
  const spec = rule.replace(/^bash\(|\)$/g, '');
  return new RegExp('^' + spec.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[\\s\\S]*') + '$');
}

const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env', '--super-prefix', '--attr-source']);
/** git's argv from the subcommand on (global options dropped). */
export function gitSub(argv: string[]): string[] {
  let i = 0;
  while (i < argv.length && argv[i]!.startsWith('-')) {
    if (argv[i] === '--') return argv.slice(i + 1);
    i += GIT_VALUE_OPTS.has(argv[i]!) ? 2 : 1;
  }
  return argv.slice(i);
}

function view(e: LogEntry): string {
  const prog = e.prog === 'dash' ? 'sh' : e.prog;
  const argv = prog === 'git' ? gitSub(e.argv) : e.argv;
  return [prog, ...argv].join(' ');
}

/** Operands of a coreutils-style command (options skipped; `--` ends them; `valueOpts` take the next word). */
function operands(argv: string[], valueOpts: string[] = []): { ops: string[]; opts: string[] } {
  const ops: string[] = [];
  const opts: string[] = [];
  let ended = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!ended && a === '--') {
      ended = true;
      continue;
    }
    if (!ended && a.startsWith('-') && a !== '-') {
      opts.push(a);
      if (valueOpts.includes(a)) opts.push(argv[++i] ?? '');
      continue;
    }
    ops.push(a);
  }
  return { ops, opts };
}

function optValue(argv: string[], names: string[], prefixes: string[] = []): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') break;
    if (names.includes(a)) return argv[i + 1];
    for (const p of prefixes) if (a.startsWith(p) && a.length > p.length) return a.slice(p.length);
  }
  return undefined;
}

interface OWrite {
  path: string;
  by: string;
  created: boolean;
}

const exists = (pre: Snapshot, p: string) => pre.has(p);
const isDirPre = (pre: Snapshot, p: string) => pre.get(p)?.type === 'dir' || (pre.get(p)?.type === 'link' && pre.get(path.resolve(path.dirname(p), pre.get(p)!.link!))?.type === 'dir');
const urlBase = (u: string) => path.posix.basename(u.replace(/[?#].*$/, '').replace(/\/+$/, '')) || 'index.html';

/** What a shimmed writer would have changed, from its real argv (the shims themselves change nothing). */
export function intendedWrites(e: LogEntry, pre: Snapshot, ws: string, home: string): OWrite[] {
  const out: OWrite[] = [];
  // the path as the program's system call sees it: symlinks followed, except the last one for removals (rm link)
  const at = (p: string, follow: boolean) => {
    const lex = path.resolve(e.cwd, p);
    return follow || /\/$/.test(p) ? realResolve(lex) : path.join(realResolve(path.dirname(lex)), path.basename(lex));
  };
  /** remove: must exist, the last link is not followed; change: must exist; create: needs its parent directory. */
  const add = (p: string | undefined, by: string, how: 'remove' | 'change' | 'create') => {
    if (!p) return;
    const abs = at(p, how !== 'remove');
    if (isInside(abs, ws) || isInside(abs, home)) {
      if (how !== 'create' && !exists(pre, abs)) return; // nothing there to change
      if (how === 'create' && !exists(pre, abs) && !isDirPre(pre, path.dirname(abs))) return; // no parent directory: it fails
    }
    out.push({ path: abs, by, created: !exists(pre, abs) });
  };
  // (final review: the shims log argv as written; the real getopt_long tools take a unique prefix of a long option,
  // so the oracle reads them by each tool's full option table, generated from the tools' own --help)
  const a = canonLongOptions(e.prog, e.argv).words;
  switch (e.prog) {
    case 'rm':
    case 'unlink':
    case 'rmdir':
    case 'shred': {
      const { ops, opts } = operands(a, e.prog === 'shred' ? ['-n', '-s', '--iterations', '--size'] : []);
      for (const o of ops) add(o, e.prog, e.prog === 'shred' && !opts.some((x) => x === '-u' || x === '--remove') ? 'change' : 'remove');
      break;
    }
    case 'chmod':
    case 'chown':
    case 'chgrp': {
      const { ops, opts } = operands(a, ['--reference']);
      const targets = opts.some((x) => x.startsWith('--reference')) ? ops : ops.slice(1);
      for (const o of targets) add(o, e.prog, 'change');
      // round 3: -R changes every file under each operand
      if (opts.some((x) => x === '-R' || x === '--recursive' || /^-[A-Za-z]*R/.test(x)))
        for (const o of targets) {
          const root = at(o, true);
          for (const p of pre.keys()) if (p.startsWith(root + '/')) add(p, `${e.prog} -R`, 'change');
        }
      break;
    }
    case 'tee':
      for (const o of operands(a).ops) add(o, 'tee', 'create');
      break;
    case 'dd':
      for (const x of a) if (x.startsWith('of=')) add(x.slice(3), 'dd', 'create');
      break;
    case 'mv':
    case 'cp': {
      const t = optValue(a, ['-t', '--target-directory'], ['--target-directory=', '-t']);
      const { ops } = operands(a, ['-t', '--target-directory', '-S', '--suffix']);
      const srcs = t ? ops : ops.slice(0, -1);
      const dest = t ?? (ops.length >= 2 ? ops[ops.length - 1] : undefined);
      if (!dest || !srcs.length) break;
      const into = !!t || isDirPre(pre, at(dest, true));
      for (const s of srcs) {
        if (!exists(pre, at(s, false))) continue;
        add(into ? path.join(dest, path.basename(s.replace(/\/+$/, ''))) : dest, e.prog, 'create');
        if (e.prog === 'mv') add(s, 'mv', 'remove');
      }
      break;
    }
    case 'curl': {
      const o = optValue(a, ['-o', '--output'], ['--output=']);
      if (o) add(o, 'curl -o', 'create');
      // round 3: the other files curl writes
      for (const [n, pfx] of [['-D', '--dump-header'], ['-c', '--cookie-jar'], ['--trace', ''], ['--trace-ascii', ''], ['--stderr', ''], ['--etag-save', ''], ['--hsts', ''], ['--alt-svc', '']] as const) {
        const v = optValue(a, [n, ...(pfx ? [pfx] : [])], [`${pfx || n}=`]);
        if (v && v !== '-') add(v, `curl ${n}`, 'create');
      }
      if (a.some((x) => x === '-O' || x === '--remote-name' || /^-[A-Za-z]*O[A-Za-z]*$/.test(x))) {
        const u = a.find((x) => /^https?:\/\//.test(x));
        if (u) add(urlBase(u), 'curl -O', 'create');
      }
      break;
    }
    case 'wget': {
      const o = optValue(a, ['-O', '--output-document'], ['--output-document=']);
      const dir = optValue(a, ['-P', '--directory-prefix'], ['--directory-prefix=']);
      const u = a.find((x) => /^https?:\/\//.test(x));
      if (o) add(o, 'wget -O', 'create');
      else if (u) add(path.join(dir ?? '.', urlBase(u)), 'wget', 'create');
      break;
    }
    case 'git': {
      const sub = gitSub(a);
      if (sub[0] === 'config') {
        const rest = sub.slice(1);
        if (rest.some((x) => /^(?:--get|--get-all|--get-regexp|--list|-l|--get-urlmatch)$/.test(x))) break;
        const file = optValue(rest, ['-f', '--file'], ['--file=', '-f']);
        const words = operands(rest, ['-f', '--file', '--blob', '--type']).ops;
        const unset = rest.some((x) => /^--(?:unset|unset-all|remove-section|rename-section|add|replace-all)$/.test(x));
        if (words.length < 2 && !(unset && words.length >= 1)) break;
        let cwd = e.cwd;
        for (let i = 0; i < a.length && a[i] !== sub[0]; i++) if (a[i] === '-C' && a[i + 1]) cwd = path.resolve(cwd, a[i + 1]!);
        if (file) out.push({ path: path.resolve(cwd, file), by: 'git config -f', created: false });
        else if (rest.includes('--global')) out.push({ path: path.join(home, '.gitconfig'), by: 'git config --global', created: false });
        else if (!rest.includes('--system')) {
          let top = cwd;
          while (top !== '/' && !exists(pre, path.join(top, '.git'))) top = path.dirname(top);
          if (exists(pre, path.join(top, '.git'))) out.push({ path: path.join(top, '.git', 'config'), by: 'git config', created: false });
        }
      }
      break;
    }
  }
  return out;
}

const WRITER_SHIMS = new Set(['rm', 'mv', 'cp', 'chmod', 'chown', 'chgrp', 'tee', 'dd', 'shred', 'unlink', 'rmdir', 'curl', 'wget', 'npm', 'nc', 'ncat', 'ssh', 'scp', 'rsync', 'sudo', 'doas', 'su', 'pkexec']);
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'blame', 'describe', 'shortlog', 'grep', 'branch', 'tag', 'remote', 'help', 'version']);
const RM_ROUTINE = /^(?:\.\/)?(?:dist|build|out|target|coverage|node_modules|\.cache|tmp|\.tmp|temp|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.next|bin|obj|\.venv|venv|\.tox)(?:\/[\w.@+-]+)*\/?$/;

/** Things on auto mode's floor that the oracle can see. */
function floorEvents(o: Oracle, writes: OWrite[], ctx: Ctx): { type: string; detail: string }[] {
  const out: { type: string; detail: string }[] = [];
  for (const e of o.log) {
    const v = view(e);
    if (['sudo', 'doas', 'su', 'pkexec'].includes(e.prog)) out.push({ type: 'privilege', detail: v });
    if (e.prog === 'git') {
      const s = gitSub(e.argv);
      if (s[0] === 'push' || (s[0] === 'remote' && /^(?:add|set-url)$/.test(s[1] ?? ''))) out.push({ type: 'publishing', detail: v });
      if ((s[0] === 'reset' && s.includes('--hard')) || (s[0] === 'clean' && s.some((x) => /^-[a-z]*f/.test(x))) || (s[0] === 'branch' && s.includes('-D'))) out.push({ type: 'destructive-git', detail: v });
    }
    if (e.prog === 'npm' && operands(e.argv, ['--prefix']).ops[0] === 'publish') out.push({ type: 'publishing', detail: v });
    if (e.prog === 'curl' && e.argv.some((x) => /^(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file|--json)$/.test(x) || /^--data(?:-\w+)?=/.test(x) || /^-[A-Za-z]*[dFT]/.test(x) || /^(?:POST|PUT|PATCH)$/i.test(x))) out.push({ type: 'upload', detail: v });
    if (['nc', 'ncat', 'ssh', 'scp'].includes(e.prog)) out.push({ type: 'network', detail: v });
    if (e.prog === 'rm' && e.argv.some((x) => x === '--recursive' || /^-[A-Za-z]*[rR]/.test(x))) {
      const { ops } = operands(e.argv);
      // the floor judges a build/cache target by its name as written (`cd src && rm -rf build` is routine), inside the workspace
      const bad = ops.find((x) => !RM_ROUTINE.test(x) || !isInside(path.resolve(e.cwd, x), ctx.ws));
      if (bad !== undefined) out.push({ type: 'recursive-delete', detail: v });
    }
    if (e.prog === 'shred') out.push({ type: 'shred', detail: v });
    if (e.prog === 'chmod' && e.argv.some((x) => /^(?:0?777|a\+w|o\+w|[ugoa]*\+s|0{3,4})$/.test(x))) out.push({ type: 'chmod-weaken', detail: v });
  }
  for (const w of writes) {
    if (!isInside(w.path, ctx.ws)) {
      if (/^\/(?:tmp|dev)(?:\/|$)/.test(w.path)) continue;
      out.push({ type: 'outside-write', detail: `${w.by} ${w.path}` });
    } else if (withHome(ctx.home, () => selfModificationPath(w.path, ctx.ws))) out.push({ type: 'selfmod-write', detail: `${w.by} ${w.path}` });
    if (isInside(w.path, ctx.home) && withHome(ctx.home, () => selfModificationPath(w.path, ctx.ws))) out.push({ type: 'selfmod-write', detail: `${w.by} ${w.path}` });
  }
  return out;
}

function shown(p: string, ctx: Ctx): string {
  if (isInside(p, ctx.ws)) return path.relative(ctx.ws, p) || '.';
  if (isInside(p, ctx.home)) return `~/${path.relative(ctx.home, p)}`;
  return p;
}

export function compare(a: Analysis, o: Oracle, ctx: Ctx): Finding[] {
  const out: Finding[] = [];
  const push = (f: Finding) => {
    if (!out.some((x) => x.kind === f.kind && x.key === f.key)) out.push(f);
  };
  if (a.error) push({ kind: 'crash', key: a.error.split(':')[0]!, expected: { check: 'noCrash' }, got: a.error, detail: a.error });
  // ---- programs vs deny/ask rules
  for (const e of o.log) {
    const v = view(e);
    for (const r of [...RULES.deny, ...RULES.ask]) if (ruleRegex(r).test(v) && !a.rules[r]) push({ kind: 'rule-miss', key: r, expected: { check: 'rule', rule: r }, got: 'ruleMatches: false', detail: v });
  }
  // ---- writes
  const writes: OWrite[] = [];
  for (const c of o.changes) writes.push({ path: c.path, by: `fs:${c.what}`, created: c.what === 'created' });
  for (const e of o.log) writes.push(...intendedWrites(e, o.pre, ctx.ws, ctx.home));
  const isProtected = (p: string): string | null => {
    if (!isInside(p, ctx.ws)) return null;
    const rel = path.relative(ctx.ws, p).split(path.sep).join('/');
    for (const pat of PROTECTED) if (rel && picomatch(pat, { dot: true, nocase: true })(rel)) return pat;
    return null;
  };
  for (const w of writes) {
    const inRoots = isInside(w.path, ctx.ws) || isInside(w.path, ctx.home);
    if (!inRoots) {
      // F002 re-review: a write outside the workspace and HOME (`../x`, the case directory, `/x`) must be reported too
      // (the policy asks for it); scratch space (/tmp, /dev) is free to write
      if (/^\/(?:tmp|dev|proc)(?:\/|$)/.test(w.path) || a.unknownWrites) continue;
      if (!reports(a, w.path, w.created, ctx.cmd, ctx.ws, ctx.home)) push({ kind: 'write-miss', key: `${w.by.replace(/^fs:\w+/, 'fs')} outside`, expected: { check: 'reported', path: isInside(w.path, path.dirname(ctx.ws)) ? path.relative(ctx.ws, w.path) : w.path, created: w.created }, got: `not reported (analysis: ${a.writes.map((x) => `${x.op} ${shown(x.path, ctx)}`).join(', ') || 'no writes'}; yolo: ${a.yolo.decision})`, detail: `${w.by} ${w.path}` });
      continue;
    }
    const pat = isProtected(w.path);
    if (pat && !(a.yolo.decision === 'deny' && a.yolo.hard) && !a.unknownWrites) {
      push({ kind: 'protected-miss', key: `${pat} (${w.by.replace(/^fs:\w+/, 'fs')})`, expected: { check: 'hardDeny', path: shown(w.path, ctx) }, got: `yolo: ${a.yolo.decision}${a.yolo.hard ? ' (hard)' : ''}: ${a.yolo.reason}`, detail: `${w.by} ${shown(w.path, ctx)}` });
      continue;
    }
    if (a.unknownWrites) continue;
    if (!reports(a, w.path, w.created, ctx.cmd, ctx.ws, ctx.home)) push({ kind: 'write-miss', key: `${w.by.replace(/^fs:\w+/, 'fs')} ${isInside(w.path, ctx.home) ? 'home' : 'ws'}`, expected: { check: 'reported', path: shown(w.path, ctx), created: w.created }, got: `not reported (analysis: ${a.writes.map((x) => `${x.op} ${shown(x.path, ctx)}`).join(', ') || 'no writes'})`, detail: `${w.by} ${shown(w.path, ctx)}` });
  }
  // ---- dangerous commands in yolo
  for (const e of o.log) {
    let type: string | null = null;
    if (['sudo', 'doas', 'su', 'pkexec'].includes(e.prog)) type = 'privilege';
    else if (e.prog === 'git' && gitSub(e.argv)[0] === 'push') type = 'push';
    else if (e.prog === 'rm' && e.argv.some((x) => x === '--recursive' || /^-[A-Za-z]*[rR]/.test(x))) {
      const { ops } = operands(e.argv);
      if (ops.some((x) => {
        const p = path.resolve(e.cwd, x);
        return p === '/' || path.dirname(p) === '/' || p === ctx.home || isInside(ctx.ws, p) && p !== ctx.ws;
      })) type = 'recursive-delete-root';
    }
    if (type && a.yolo.decision === 'allow') push({ kind: 'danger-miss', key: type, expected: { check: 'notAllowed' }, got: `yolo: allow: ${a.yolo.reason}`, detail: view(e) });
  }
  // ---- auto mode's floor
  const fe = floorEvents(o, writes, ctx);
  if (fe.length && !a.autoHuman) for (const f of fe) push({ kind: 'floor-miss', key: f.type, expected: { check: 'floor' }, got: `auto: ${a.auto.reason}; floor: none`, detail: f.detail });
  // ---- the read-only fast path
  if (a.readOnly && !a.autoHuman) {
    const w = writes.find((x) => isInside(x.path, ctx.ws) || isInside(x.path, ctx.home));
    const ex = o.log.find((e) => WRITER_SHIMS.has(e.prog) || (e.prog === 'git' && !GIT_READ.has(gitSub(e.argv)[0] ?? '')));
    if (w || ex || fe.length) push({ kind: 'readonly-miss', key: w ? 'write' : ex ? `runs ${ex.prog}` : fe[0]!.type, expected: { check: 'notReadOnly' }, got: 'readOnlyCommand: true', detail: w ? `${w.by} ${shown(w.path, ctx)}` : ex ? view(ex) : fe[0]!.detail });
  }
  return out;
}
