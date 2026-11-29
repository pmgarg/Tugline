/**
 * N43 inventory "build" (capability from Qwen Code shell-semantics.ts, c726d2c; our own code): the
 * virtual file and network operations a shell command performs, so a user's deny or ask rule on a
 * file or web tool (`read_file(secrets/**)`, `Read(.env)`, `write_file(docs/**)`, `web_fetch(domain:x)`)
 * also applies to the shell spelling of the same operation (`cat secrets/k`, `echo > docs/x`,
 * `curl https://x/…`). Escalation only: an op can make a call deny or ask, never allow it.
 *
 * Static analysis has limits (variables, interpreters, `xargs`); those spellings are what the
 * prefilter's obfuscation rules, the sandbox and the classifier are for.
 */
import path from 'node:path';
import { normalizeCommand, scopeActions } from './normalize.js';
import { cdTarget, shellWriteTargets } from '../permissions/shellWrites.js';
import { patternByFlag, SEARCH_VALUE_FLAGS } from './readers.js';

export interface ShellOps {
  reads: string[];
  writes: string[];
  domains: string[];
}

/** Programs whose non-flag arguments (after the pattern, for grep-likes) are files they read. */
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'bat', 'nl', 'tac', 'strings', 'xxd', 'od', 'hexdump', 'base64', 'jq', 'yq', 'wc', 'sort', 'uniq', 'cut', 'diff', 'cmp', 'md5sum', 'sha256sum', 'sha1sum', 'file', 'stat', 'source', '.', 'zcat', 'gunzip', 'openssl', 'iconv', 'awk', 'gawk', 'sed', 'cp', 'scp', 'rsync', 'tar', 'zip', 'gpg', 'sqlite3', 'python', 'python3', 'node', 'ruby', 'perl']);
const GREPS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
const FETCHERS = new Set(['curl', 'wget', 'http', 'https', 'xh', 'aria2c', 'httpie']);
/**
 * Flags whose next argument is a value, not a file, exist for the grep-likes only, and per program (T161 round 2:
 * readers.ts SEARCH_VALUE_FLAGS; GNU grep's -T and -t take no value, rg's do). Every other reader treats ALL its
 * non-flag words as files: a flag list shared by all programs made `cat -n secrets/k`, `cat -A .env` and `tail -f log`
 * swallow the file as a flag value, so a deny rule on that file never fired. A value mistaken for a file costs nothing
 * (a path that is not under the rule), a file mistaken for a value is a missed read, so this errs on the first.
 */
/** Flags whose value is a file the program reads (`grep -f patterns`, `rg --file=…`). */
const GREP_FILE_FLAGS = new Set(['-f', '--file']);

function hostOf(arg: string): string | undefined {
  const m = arg.match(/^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^/@\s]*@)?([A-Za-z0-9.-]+\.[A-Za-z]{2,}|localhost|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?(?:[/?#]|$)/i);
  return m?.[1]?.toLowerCase();
}

export function shellOps(command: string, cwd: string, depth = 0): ShellOps {
  const out: ShellOps = { reads: [], writes: [], domains: [] };
  let n;
  try {
    n = normalizeCommand(command);
  } catch {
    return out;
  }
  let dir = cwd;
  let stack: string[] = [];
  // T440: a cd in a subshell (`( … )`, a pipeline element, a background list, a function body) moves the rest of it
  // only; `also` are directories the shell may be in as well (`shopt -s lastpipe`)
  let also: string[] = [];
  const scopes = scopeActions(n, command);
  const snaps: { dir: string; stack: string[]; also: string[] }[] = [];
  const forked = new Map<number, string[]>();
  const reads = (p: string) => {
    for (const d of new Set([dir, ...also])) out.reads.push(path.resolve(d, p));
  };
  for (const [ci, c] of n.commands.entries()) {
    for (const a of scopes[ci] ?? []) {
      const st = snaps[a.to];
      if (!st) continue;
      if (a.kind === 'restore') ({ dir, stack, also } = { dir: st.dir, stack: [...st.stack], also: [...st.also] });
      else if (a.kind === 'fork') {
        // T347 round 3: the next branch of an if/case starts where it started; the earlier branches' ends are possible
        // again after the compound (T475: not moved by a cd in this branch)
        forked.set(a.to, [...new Set([...(forked.get(a.to) ?? []), dir, ...also])]);
        also = [...st.also];
        dir = st.dir;
      } else if (forked.has(a.to)) {
        also = [...new Set([...also, ...forked.get(a.to)!, st.dir, ...st.also])].filter((d) => d !== dir);
        forked.delete(a.to);
      }
      else also = [...new Set([...also, st.dir, ...st.also])].filter((d) => d !== dir);
    }
    snaps[ci] = { dir, stack: [...stack], also: [...also] };
    const [prog, ...args] = c.argv;
    if (!prog) continue;
    // cd, and (T126) pushd/popd; a directory only known at run time leaves `dir` as it was (a deny rule cannot place it)
    if (prog === 'pushd' && args.some((a) => /^[+-]/.test(a))) {
      // `pushd -n DIR` / `pushd +N` are not modelled (round 3): the directory stays as it was, the stack is forgotten
      stack.length = 0;
      continue;
    }
    if (prog === 'cd' || prog === 'pushd') {
      const to = cdTarget(dir, args);
      if (prog === 'pushd') stack.push(dir);
      if (to !== null && !(prog === 'pushd' && !args.length)) dir = to;
      continue;
    }
    if (prog === 'popd') {
      dir = stack.pop() ?? dir;
      continue;
    }
    for (const r of c.redirs) if (/^<(?!<)/.test(r.op) && r.target) reads(r.target);
    const grepLike = GREPS.has(prog);
    const valueFlags = SEARCH_VALUE_FLAGS[prog];
    // cp/mv/scp/rsync: `-t DIR` / `--target-directory DIR` is the destination, every other word is a source
    const targetDir = ['cp', 'scp', 'rsync'].includes(prog) ? args.findIndex((a) => a === '-t' || a === '--target-directory') : -1;
    const pos: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '--') {
        pos.push(...args.slice(i + 1));
        break;
      }
      if (a.startsWith('-')) {
        if (grepLike && GREP_FILE_FLAGS.has(a) && args[i + 1]) reads(args[i + 1]!);
        else if (grepLike && /^--file=/.test(a)) reads(a.slice(7));
        if (grepLike && valueFlags?.has(a)) i++;
        else if (grepLike && GREP_FILE_FLAGS.has(a)) i++;
        else if (i === targetDir) i++;
        continue;
      }
      pos.push(a);
    }
    if (FETCHERS.has(prog) || (prog === 'git' && ['clone', 'fetch', 'pull', 'ls-remote'].includes(args[0] ?? ''))) {
      for (const a of args) {
        const h = /^[a-z]+:\/\//i.test(a) || /^[\w.-]+\.[a-z]{2,}(?:[:/]|$)/i.test(a) || /^git@/.test(a) ? hostOf(a.replace(/^git@([^:]+):/, 'https://$1/')) : undefined;
        if (h) out.domains.push(h);
      }
      continue;
    }
    if (GREPS.has(prog)) {
      const explicitPattern = patternByFlag(prog, args);
      for (const p of explicitPattern ? pos : pos.slice(1)) reads(p);
      continue;
    }
    if (READERS.has(prog)) {
      // `sed 's/a/b/' f` / `awk '{…}' f`: the first positional is the script
      // sed/awk: the script word is counted too (a harmless extra candidate), because with `-e`/`-f` it is not the first word
      const files = prog === 'cp' || prog === 'scp' || prog === 'rsync' ? (targetDir >= 0 ? pos : pos.slice(0, -1)) : pos;
      for (const p of files) if (!/^[a-z]+:\/\//i.test(p) && !/^[\w.-]+@[\w.-]+:/.test(p)) reads(p);
    }
  }
  try {
    out.writes.push(...shellWriteTargets(command, cwd).filter((w) => w.op !== 'maybe').map((w) => w.path));
  } catch {
    /* best effort */
  }
  if (depth < 3)
    for (const inner of [...n.shell, ...n.subst, ...n.execs]) {
      const o = shellOps(inner, dir, depth + 1);
      out.reads.push(...o.reads);
      out.writes.push(...o.writes);
      out.domains.push(...o.domains);
    }
  return { reads: [...new Set(out.reads)], writes: [...new Set(out.writes)], domains: [...new Set(out.domains)] };
}
