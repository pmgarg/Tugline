/**
 * Command-line normalisation for the C3 prefilter (WS3 v1.1 G1).
 *
 * The prefilter's rules are regexes over the command text, so every spelling
 * the shell treats as the same command is a way around them: `r\m`, `'rm'`,
 * `RM`, `/bin/rm`, `nice -n 19 rm`, `rm -fvr`, `curl -sF`, `--data=@x` … This
 * module lexes the line roughly the way a POSIX shell does and re-prints it in
 * canonical forms, so the rules can be matched against the raw command *and*
 * these forms. It is only ever used to escalate more (a form can add hits,
 * never remove one), so a lexing mistake costs at most an extra prompt.
 *
 * The forms are for matching, not for running: words are re-quoted with
 * double quotes only so that later quote-aware passes (`splitCommandSegments`,
 * `argv`) still see one argument as one argument.
 */
import os from 'node:os';
import path from 'node:path';
import { skipWrapper, WRAPPERS, type WrapperEffects } from './wrappers.js';
import { gitConfigWrites, parseGitGlobal } from './gitConfigKeys.js';

/**
 * A `redir` token for a here-document (`<<`, `<<-`) also carries the body, which is data for the command, not commands.
 * `unterminated`: no line matched the delimiter, so the body ran to the end of the text. That is also what a `<<` the
 * lexer mistook for a here-document looks like, so such a body is analysed as commands as well (fail closed, T190).
 */
/** `lit` (T362): every `$` of the word was quoted (`'$X'`, `\$X`), so no variable of the line is substituted in it. */
/** `dq` (T362 round 3): every live `$` of the word is inside double quotes: its expansion is one word (no splitting). */
type Tok = { k: 'word'; v: string; subs?: string[]; lit?: boolean; qd?: boolean; qg?: boolean; dq?: boolean } | { k: 'op'; v: string } | { k: 'redir'; v: string; body?: string; unterminated?: boolean };

/** One simple command: the real program and its canonical arguments, and its redirections (targets unquoted). */
export interface SimpleCommand {
  argv: string[];
  redirs: { op: string; target: string }[];
  /** Wrapper programs before the real one (`xargs`, `sudo`, `timeout` …), canonical names. */
  wrappers?: string[];
  /** Every word before the real program (wrappers with their options), as written. */
  head?: string[];
  /** The real program (canonical name) and its arguments as written (short flags not split). */
  rawArgv?: string[];
  /** The operator that ends this command (`|`, `&&`, `;` …), when one does. */
  sep?: string;
  /**
   * Round 4: the program gets words only known at run time: it runs under xargs or parallel (its input), or its first
   * argument (git's subcommand after the global options) is an expansion (`git $(echo push)`, `git ${X:-push}`).
   */
  runtimeArgs?: boolean;
  /**
   * T341 (fuzz): the code this command runs besides itself (its `$(…)`, `<(…)`, `sh -c` / `eval` code, find -exec
   * commands, a called line-defined function's body …), so callers can analyse it where it runs (its directory).
   */
  inner?: string[];
  /** T347 (fuzz): how many `(` subshells this command is inside (a `cd` in one does not outlive it). */
  sub?: number;
  /**
   * T440: the operators between the previous command's `sep` and this command (`(` `)` and the separator after a
   * `)`, which end no simple command of their own: `cd x && (y) & z` gives z the pre [')', '&']).
   */
  pre?: string[];
  /** T440: this command is part of the body of a function defined on the line (it does not run where it is written). */
  fn?: string;
  /**
   * T440: code this command runs in the CURRENT shell (`eval CODE`, `source /dev/stdin <<< CODE`): a `cd` in it moves
   * the commands after this one.
   */
  here?: string[];
  /** T440: the body of the line-defined function this command calls (it runs in the current shell too). */
  call?: string;
  /**
   * T445: words (and redirection targets) of this command with a quoted `$` or backquote (`'$HOME/x'`): their text is
   * literal, so as a file name it is the name as written, not an expansion.
   */
  literal?: string[];
  /** T447: words with a quoted glob character (`"*.pyc"`): not patterns bash expands (or removes under nullglob). */
  quotedGlob?: string[];
  /** T349 round 3: the program an interpreter reads from a here-string or here-document. */
  stdinCode?: string;
  /** T342 round 3: the variables the line puts in this program's environment (exports, inline and env assignments). */
  env?: Record<string, string>;
  /** T341 round 3: commands find -execdir / -okdir run in each found file's directory. */
  execdir?: string[];
  /** T340 round 3: files the wrappers themselves write (`time -o F`, `strace -o F`, flock's lock file). */
  wrapperWrites?: { path: string; by: string }[];
  /** T340 round 3: directories a wrapper runs the program in (`env -C DIR`, `sudo -D DIR`), in order. */
  chdir?: string[];
}

/** T344/T363 round 3: what a word xargs -I / parallel fills in from its input stands for (an expansion: run time). */
export const INPUT_WORD = '${__xargs_input__}';

export interface Normalized {
  /** The simple commands of the line in order (R1 uses them for write targets). */
  commands: SimpleCommand[];
  /** `kept`: wrappers (sudo, nice …) still present; `resolved`: the real program first. Both canonical. */
  kept: string;
  resolved: string;
  /** Code the line hands to a shell as a string: `sh -c` / `bash -lc` args, `eval`, `env -S`. */
  shell: string[];
  /** Bodies of `$(…)` and backtick command substitutions (they run too). */
  subst: string[];
  /** Program words whose name is only known at run time (`$(echo rm) -rf x`). */
  dynamic: string[];
  /**
   * Commands another program runs for it, as command lines: `find … -exec CMD {} ;` (also -execdir/-ok/-okdir, gfind,
   * bfs), `fd … -x/--exec/-X/--exec-batch CMD`. `watch CMD` runs its words through `sh -c`, so it is in `shell`.
   */
  execs: string[];
  /** T440: operators after the last simple command (`(cd x; y) &` ends with `&`). */
  trailing?: string[];
}

const CONTROL = ['&&', '||', '|&', ';;', '|', ';', '&', '(', ')', '\n'];
const REDIR = /^(?:\d*(?:>>|>\||>&|<<<|<<-|<<|<&|<>|>|<)|&>>|&>)/;

/**
 * Read a balanced `[…]` span starting at `i` (pointing at `[`), stopping at a newline; returns the end index. Command
 * substitutions inside it run (`a[$(cmd)]=1`, `$[ $(cmd) ]`): their bodies are added to `nested`.
 */
function readBracket(s: string, i: number, nested: string[]): number {
  let depth = 0;
  for (let j = i; j < s.length; j++) {
    const c = s[j]!;
    if (c === '\\') j++;
    else if (c === '\n') return j - 1;
    else if (c === "'") {
      const e = s.indexOf("'", j + 1);
      j = e < 0 ? s.length : e;
    } else if (c === '$' && s[j + 1] === '(') {
      const [, body, end] = readSubst(s, j);
      nested.push(body);
      j = end;
    } else if (c === '`') {
      const [, body, end] = readBacktick(s, j);
      nested.push(body);
      j = end;
    } else if (c === '[') depth++;
    else if (c === ']' && --depth === 0) return j;
  }
  return s.length - 1;
}

/** T355: read a balanced `{…}` of a parameter expansion starting at `i` (pointing at `{`); its substitutions go to `nested`. */
function readBrace(s: string, i: number, nested: string[]): number {
  let depth = 0;
  let q: string | null = null;
  for (let j = i; j < s.length; j++) {
    const c = s[j]!;
    if (c === '\\') {
      j++;
      continue;
    }
    if (q === "'") {
      if (c === "'") q = null;
      continue;
    }
    if (c === '"') q = q === '"' ? null : '"';
    else if (c === "'" && !q) q = "'";
    else if (c === '$' && s[j + 1] === '(') {
      const [, body, end] = readSubst(s, j);
      nested.push(body);
      j = end;
    } else if (!q && (c === '<' || c === '>') && s[j + 1] === '(') {
      // T355 round 3: a process substitution in the operand runs too (`${X:-<(cmd)}`; not inside double quotes)
      const [, body, end] = readSubst(s, j);
      nested.push(body);
      j = end;
    } else if (c === '`') {
      const [, body, end] = readBacktick(s, j);
      nested.push(body);
      j = end;
    } else if (!q && c === '{') depth++;
    else if (!q && c === '}' && --depth === 0) return j;
  }
  return s.length - 1;
}

/** Read a balanced `$(…)` starting at `i` (pointing at `$`); returns [text, body, end index]. */
function readSubst(s: string, i: number): [string, string, number] {
  let depth = 0;
  let j = i + 1;
  let q: string | null = null;
  // T359 (fuzz): a `case` pattern's `)` (`$(case x in x) rm y;; esac)`) does not end the substitution
  let cases = 0;
  for (; j < s.length; j++) {
    const c = s[j]!;
    if (q) {
      if (c === '\\' && q === '"') j++;
      else if (c === q) q = null;
      continue;
    }
    const atWord = j === 0 || /[\s;&|(]/.test(s[j - 1]!);
    if (atWord && /^case(?=\s)/.test(s.slice(j, j + 5))) cases++;
    else if (atWord && /^esac(?![\w-])/.test(s.slice(j, j + 5))) cases = Math.max(0, cases - 1);
    if (c === '\\') j++;
    else if (c === "'" || c === '"') q = c;
    else if (c === '(') depth++;
    else if (c === ')' && cases > 0 && depth === 1) continue;
    else if (c === ')' && --depth === 0) break;
  }
  const text = s.slice(i, j + 1);
  // T358 (fuzz): `$((cmd) > f)` is a command substitution that starts with a subshell, not arithmetic: only `$((…))`
  // is arithmetic (its last character used to be cut off: `> tests/a.ts` became `> tests/a.t`)
  const body = text.startsWith('$((') && text.endsWith('))') ? text.slice(3, -2) : text.slice(2, text.endsWith(')') ? -1 : undefined);
  return [text, body, j];
}

function readBacktick(s: string, i: number): [string, string, number] {
  let j = i + 1;
  let body = '';
  for (; j < s.length && s[j] !== '`'; j++) body += s[j] === '\\' && j + 1 < s.length ? s[++j] : s[j];
  return [s.slice(i, j + 1), body, j];
}

/** ANSI-C `$'…'` decoding of the simple escapes (enough to see `$'\x72\x6d'` as `rm`). */
function ansiC(body: string): string {
  return body.replace(/\\(x[0-9a-fA-F]{1,2}|[0-7]{1,3}|u[0-9a-fA-F]{1,4}|.)/g, (_, e: string) => {
    if (/^x/.test(e)) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^u/.test(e)) return String.fromCharCode(parseInt(e.slice(1), 16));
    if (/^[0-7]/.test(e)) return String.fromCharCode(parseInt(e, 8));
    return ({ n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' } as Record<string, string>)[e] ?? e;
  });
}

/** Lex a command line into words (quotes and escapes removed), control operators and redirections. */
export function lex(s: string, nested: string[] = []): Tok[] {
  const out: Tok[] = [];
  let i = 0;
  // here-documents: the redirection, then its delimiter word, then (after the line ends) the body up to the delimiter
  let awaiting: { tok: Extract<Tok, { k: 'redir' }>; strip: boolean } | null = null;
  const pending: { tok: Extract<Tok, { k: 'redir' }>; strip: boolean; delim: string }[] = [];
  // T190: open parentheses of an arithmetic command `(( … ))` / `for (( … ))`: a `<<` inside is a shift, not a here-document
  let arith = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === ' ' || c === '\t') {
      i++;
      continue;
    }
    if (c === '\\' && s[i + 1] === '\n') {
      i += 2;
      continue;
    }
    if (c === '#') {
      while (i < s.length && s[i] !== '\n') i++;
      continue;
    }
    // round 5: process substitution `<(…)` / `>(…)` runs its command; the word stands for a file descriptor path
    if ((c === '<' || c === '>') && s[i + 1] === '(') {
      const [text, body, end] = readSubst(s, i);
      nested.push(body);
      out.push({ k: 'word', v: text, subs: [body] });
      i = end + 1;
      if (awaiting) {
        pending.push({ ...awaiting, delim: text });
        awaiting = null;
      }
      continue;
    }
    const r = REDIR.exec(s.slice(i));
    if (r) {
      const tok: Extract<Tok, { k: 'redir' }> = { k: 'redir', v: r[0] };
      out.push(tok);
      if (/<<-?$/.test(r[0]) && arith === 0) awaiting = { tok, strip: r[0].endsWith('-') };
      i += r[0].length;
      continue;
    }
    const op = CONTROL.find((o) => s.startsWith(o, i));
    if (op) {
      if (op === '(') arith = arith > 0 ? arith + 1 : s[i + 1] === '(' ? 1 : 0;
      else if (op === ')' && arith > 0) arith--;
      out.push({ k: 'op', v: op === '\n' ? ';' : op });
      i += op.length;
      if (op === '\n') {
        // the bodies of the here-documents opened on this line start now and end at their delimiter line
        for (const h of pending.splice(0)) {
          const lines: string[] = [];
          let ended = false;
          while (i < s.length) {
            const nl = s.indexOf('\n', i);
            const line = s.slice(i, nl < 0 ? s.length : nl);
            i = nl < 0 ? s.length : nl + 1;
            if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim) {
              ended = true;
              break;
            }
            lines.push(line);
          }
          h.tok.body = lines.join('\n');
          if (!ended) h.tok.unterminated = true;
        }
      }
      continue;
    }
    // A word: everything up to unquoted blank / operator / redirection.
    let w = '';
    const n0 = nested.length;
    // T362: where the `$`s of the word come from (quoted ones are literal text, not variables)
    let quotedDollar = false;
    const live0 = () => (w.match(/\$/g) ?? []).length;
    let quotedCount = 0;
    let dqDollar = 0;
    // T447: a glob character of the word is quoted (`"*.pyc"`): bash does not expand that word as a pattern
    let quotedGlob = false;
    const globIn = (t: string) => {
      if (/[*?[]/.test(t)) quotedGlob = true;
    };
    while (i < s.length) {
      const ch = s[i]!;
      if (ch === ' ' || ch === '\t' || CONTROL.some((o) => s.startsWith(o, i))) break;
      if ((ch === '>' || ch === '<') || (ch === '&' && s[i + 1] === '>')) break;
      if (ch === '\\') {
        if (s[i + 1] === '$') {
          quotedDollar = true;
          quotedCount++;
        }
        if (s[i + 1] !== '\n' && i + 1 < s.length) w += s[i + 1];
        globIn(s[i + 1] ?? '');
        i += 2;
      } else if (ch === "'") {
        const end = s.indexOf("'", i + 1);
        const part = s.slice(i + 1, end < 0 ? undefined : end);
        globIn(part);
        const k = (part.match(/\$/g) ?? []).length;
        if (k) {
          quotedDollar = true;
          quotedCount += k;
        }
        w += part;
        i = end < 0 ? s.length : end + 1;
      } else if (ch === '$' && s[i + 1] === "'") {
        let j = i + 2;
        let body = '';
        for (; j < s.length && s[j] !== "'"; j++) body += s[j] === '\\' && j + 1 < s.length ? s[j] + s[++j] : s[j];
        const part = ansiC(body);
        globIn(part);
        const k = (part.match(/\$/g) ?? []).length;
        if (k) {
          quotedDollar = true;
          quotedCount += k;
        }
        w += part;
        i = j + 1;
      } else if (ch === '"') {
        let j = i + 1;
        const from = w.length;
        for (; j < s.length && s[j] !== '"'; j++) {
          const d = s[j]!;
          if (d === '\\' && j + 1 < s.length && '$`"\\\n'.includes(s[j + 1]!)) {
            if (s[j + 1] !== '\n') w += s[j + 1];
            // T445: `"\$HOME"` is a literal `$` too
            if (s[j + 1] === '$') {
              quotedDollar = true;
              quotedCount++;
            }
            j++;
          } else if (d === '$' && /[A-Za-z_{0-9@*#?$!-]/.test(s[j + 1] ?? '')) {
            w += d;
            dqDollar++;
          } else if (d === '$' && s[j + 1] === '(') {
            const [text, body, end] = readSubst(s, j);
            w += text;
            nested.push(body);
            j = end;
          } else if (d === '`') {
            const [text, body, end] = readBacktick(s, j);
            w += text;
            nested.push(body);
            j = end;
          } else w += d;
        }
        globIn(w.slice(from));
        i = j + 1;
      } else if (ch === '$' && s[i + 1] === '(') {
        const [text, body, end] = readSubst(s, i);
        w += text;
        nested.push(body);
        i = end + 1;
      } else if (ch === '`') {
        const [text, body, end] = readBacktick(s, i);
        w += text;
        nested.push(body);
        i = end + 1;
      } else if (ch === '$' && s[i + 1] === '[') {
        // `$[1<<2]`: old-style arithmetic, one word (its `<<` is a shift)
        const end = readBracket(s, i + 1, nested);
        w += s.slice(i, end + 1);
        i = end + 1;
      } else if (ch === '[' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(w)) {
        // `a[1<<2]=x`: an array subscript is arithmetic too
        const end = readBracket(s, i, nested);
        w += s.slice(i, end + 1);
        i = end + 1;
      } else if (ch === '$' && s[i + 1] === '{') {
        // T355 (fuzz): `${X:-$(cmd)}`, `${X:=`cmd`}`: the operand's substitutions run when the default is used
        const end = readBrace(s, i + 1, nested);
        w += s.slice(i, end + 1);
        i = end + 1;
      } else {
        w += ch;
        i++;
      }
    }
    const tok: Extract<Tok, { k: 'word' }> = nested.length > n0 ? { k: 'word', v: w, subs: nested.slice(n0) } : { k: 'word', v: w };
    if (quotedDollar && live0() === quotedCount) tok.lit = true;
    if (dqDollar && live0() === quotedCount + dqDollar) tok.dq = true;
    // T443: some `$` of the word is literal text (quoted)
    if (quotedDollar) tok.qd = true;
    if (quotedGlob) tok.qg = true;
    out.push(tok);
    if (awaiting) {
      pending.push({ ...awaiting, delim: w });
      awaiting = null;
    }
  }
  return out;
}

/** Lower-cased basename of a command word (`/usr/bin/GIT` → `git`); words built at run time are left alone. */
export function progName(w: string): string {
  if (/[$`]/.test(w)) return w;
  return path.posix.basename(w.replace(/\/+$/, '')).toLowerCase() || w;
}

/** Short options that take a value, per program (the value is the rest of the group or the next word). */
const VALUE_SHORT: Record<string, string> = {
  curl: 'AbcCdDeEFHKmoPQrTuUwxXyYz',
  xh: 'ahfo',
  wget: 'aAbBdDeiIlnoOPQrRtTUwxX',
  ssh: 'bBcDEeFIiJlLmOopQRSwW',
  scp: 'cDFiJloPS',
  sftp: 'BbcDFiJloPRsS',
  rsync: 'eBfMT',
  grep: 'efmABCdD',
  egrep: 'efmABCdD',
  fgrep: 'efmABCdD',
  rg: 'efgmtTABCjMrE',
  git: 'cC',
  tar: 'fCbHIKLNTVX',
  head: 'nc',
  tail: 'ncs',
  sort: 'ktoST',
  cut: 'bcdf',
  sed: 'efl',
  awk: 'fvF',
  xargs: 'IinPLldsEea',
  sudo: 'ugCDhprtTUR',
  doas: 'uC',
  nice: 'n',
  timeout: 'sk',
  env: 'uCS',
  docker: 'eHlpvwuc',
  kubectl: 'nolfcs',
  npm: 'w',
  ln: 't',
  cp: 'tS',
  mv: 'tS',
  install: 'gmoStT',
  chmod: '',
  rm: '',
  zip: 'bntP',
  unzip: 'dPx',
  openssl: '',
  base64: 'w',
  mysql: 'uphPDeS',
  psql: 'cdfhpUvoT',
  'redis-cli': 'hpanu',
  python: 'cmWXQ',
  python3: 'cmWXQ',
  node: 'erp',
  // T348 round 3: perl's -l takes only attached digits (`-le CODE` is -l, -e CODE), like -0 and -i
  perl: 'eEImMx',
  ruby: 'eIrCEx',
  php: 'rBRFEcdz',
};
/** Programs whose options are single-dash words (`-name`, `-jar`, `-Command`): never split. */
const NO_SPLIT = new Set(['find', 'gfind', 'bfs', 'java', 'javac', 'go', 'gcc', 'g++', 'cc', 'c++', 'clang', 'clang++', 'ld', 'tsc', 'ffmpeg', 'ffprobe', 'convert', 'magick', 'xcodebuild', 'openssl', 'sqlite3', 'terraform', 'pwsh', 'powershell', 'osascript', 'qemu-system-x86_64', 'dotnet', 'mongosh', 'mongo', 'security', 'iptables', 'ip6tables', 'nft', 'xdotool', 'wmctrl', 'tesseract', 'cmake']);

/** Split one short-option group: `-sSF` → `-s -S -F`, `-d@x` → `-d @x`, `-n19` → `-n 19`. */
function splitShort(group: string, values: string | undefined): string[] {
  const body = group.slice(1);
  if (values === undefined) return /^[A-Za-z]{2,}$/.test(body) ? [...body].map((c) => '-' + c) : [group];
  if (!/^[A-Za-z]/.test(body)) return [group];
  const out: string[] = [];
  for (let k = 0; k < body.length; k++) {
    const c = body[k]!;
    if (!/[A-Za-z0-9]/.test(c)) return [group];
    out.push('-' + c);
    if (values.includes(c) && k + 1 < body.length) {
      out.push(body.slice(k + 1));
      break;
    }
  }
  return out;
}

/** Canonical option spelling for a program's arguments: split short groups, `--flag=value` → `--flag value`. */
export function expandFlags(prog: string, args: string[]): string[] {
  const out: string[] = [];
  const values = VALUE_SHORT[prog];
  let ended = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (ended || !a.startsWith('-') || a === '-') {
      out.push(a);
      continue;
    }
    if (a === '--') {
      ended = true;
      out.push(a);
      continue;
    }
    const eq = /^(--[A-Za-z0-9][\w.-]*)=([\s\S]*)$/.exec(a);
    if (eq) {
      out.push(eq[1]!, eq[2]!);
      continue;
    }
    if (a.startsWith('--') || NO_SPLIT.has(prog) || a.length <= 2) {
      out.push(a);
      // A value-taking short flag keeps its value as the next word, unsplit.
      if (a.length === 2 && values?.includes(a[1]!) && i + 1 < args.length) out.push(args[++i]!);
      continue;
    }
    const parts = splitShort(a, values);
    out.push(...parts);
    const last = parts[parts.length - 1]!;
    // `-sSo file`: the group ends in a value flag, so the next word is its value.
    if (parts.length > 1 && last.length === 2 && last.startsWith('-') && values?.includes(last[1]!) && i + 1 < args.length) out.push(args[++i]!);
  }
  return out;
}

const SHELL_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', '{', '}', 'fi', 'done']);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const SHELLS = /^(?:ba|z|da|k|fi|c|tc|mk|a|y|)sh$/;

/**
 * Index of the real program in a simple command's words, following the wrappers of the one wrapper table
 * (wrappers.ts: `command`, `env`, `nice`, `nohup`, `timeout N`, `sudo`, `doas`, `xargs`, `time`, `chrt`, `uv run` …)
 * with each one's option grammar. Code a wrapper runs as a shell line goes to `nested`; T340 round 3: what the
 * wrappers do besides running the program (an option or operand the grammar cannot place, files they write, the
 * directory they run it in, xargs replacement strings) goes to `fx`.
 */
export function resolveProgram(t: string[], nested: string[] = [], positions: number[] = [], fx: WrapperEffects = { code: [], outputs: [], chdir: [] }): number {
  let i = 0;
  for (let guard = 0; guard < 32 && i < t.length; guard++) {
    const w = t[i]!;
    if (ASSIGN.test(w)) {
      i++;
      continue;
    }
    positions.push(i);
    const p = progName(w);
    if (SHELL_WORDS.has(p)) i++;
    // round 5: `function NAME { …; }` (keyword form) and `coproc [NAME] COMMAND` run the command after them
    else if (p === 'function') i += 2;
    else if (p === 'coproc') i += t[i + 2] === '{' ? 2 : 1;
    else if (p === 'command') {
      // `command -v x` / `-V` only looks x up; it does not run it.
      let j = i + 1;
      while (t[j] && /^-[pvV]+$/.test(t[j]!)) {
        if (/[vV]/.test(t[j]!)) return i;
        j++;
      }
      if (t[j] === '--') j++;
      i = j;
    } else if (p === 'env') {
      const before = fx.code.length;
      let j = skipWrapper(t, i, fx);
      // (env -S STRING: the string's words are the command and its first arguments)
      for (const c of fx.code.slice(before)) nested.push(c);
      fx.code.length = before;
      if (j < 0) return i; // bare `env` (or `env -i`, `env -u X`) prints the environment
      while (j < t.length && ASSIGN.test(t[j]!)) j++;
      if (j >= t.length) return i;
      i = j;
    } else if (p === 'parallel') {
      // parallel [options] COMMAND ::: args; a one-word command with blanks is run by a shell
      const j = skipWrapper(t, i, fx);
      if (j < 0) return i;
      if (/\s/.test(t[j]!) && (t[j + 1] === undefined || /^:::/.test(t[j + 1]!))) {
        nested.push(t[j]!);
        return i;
      }
      i = j;
    } else if (p === 'nix') {
      // `nix develop … -c CMD …` / `nix shell PKGS -c CMD`: the words after -c / --command
      const sub = t.findIndex((x, k) => k > i && !x.startsWith('-'));
      if (sub < 0 || !/^(?:develop|shell)$/.test(t[sub]!)) return i;
      const c = t.findIndex((x, k) => k > sub && (x === '-c' || x === '--command'));
      if (c < 0 || c + 1 >= t.length) return i;
      i = c + 1;
    } else if (WRAPPERS[p]) {
      const before = fx.code.length;
      const j = skipWrapper(t, i, fx);
      for (const c of fx.code.slice(before)) nested.push(c);
      fx.code.length = before;
      if (j < 0) return i;
      if (fx.shell) {
        nested.push(t.slice(j).join(' '));
        fx.shell = false;
        return i;
      }
      i = j;
    } else return i;
  }
  return Math.min(i, t.length);
}

/** `sh -c CODE` / `bash -lc CODE` / `eval CODE…` in one simple command's words (program at index 0). */
function shellCode(argv: string[]): string | undefined {
  const p = argv[0];
  if (!p) return undefined;
  if (p === 'eval') return argv.slice(1).join(' ');
  // round 5: `trap CODE SIGNAL…` runs CODE later in the same shell (`trap - SIG` / `trap -p` / `trap -l` run nothing)
  if (p === 'trap') {
    const k = argv.findIndex((a, x) => x > 0 && a !== '--');
    const code = k > 0 ? argv[k] : undefined;
    return code !== undefined && code !== '-' && !/^-[pl]+$/.test(code) && argv.length > k + 1 ? code : undefined;
  }
  // `script [options] [file]` runs `-c CODE` / `--command CODE` in a shell
  if (p === 'script') {
    const k = argv.findIndex((a, x) => x > 0 && (a === '-c' || a === '--command'));
    return k > 0 ? argv[k + 1] : undefined;
  }
  // T350 round 3: su / runuser (su's grammar): -c CODE / --command=CODE / --session-command CODE take a value, which
  // may be attached (`-cCODE`); the user name may come before or after
  if (p === 'su' || p === 'runuser') {
    for (let k = 1; k < argv.length; k++) {
      const a = argv[k]!;
      if (a === '--') break;
      const long = /^--(?:command|session-command)(?:=([\s\S]*))?$/.exec(a);
      if (long) return long[1] ?? argv[k + 1];
      if (/^-[sgGw]$/.test(a) || a === '--shell' || a === '--group' || a === '--supp-group' || a === '--whitelist-environment' || a === '--user' || a === '-u') {
        k++;
        continue;
      }
      const m = /^-([A-Za-z]*?)c([\s\S]*)$/.exec(a);
      if (m && /^[flmpP]*$/.test(m[1]!)) return m[2] || argv[k + 1];
    }
    return undefined;
  }
  // fish: -c CODE / --command=CODE and -C / --init-command CODE take a value
  if (p === 'fish') {
    for (let k = 1; k < argv.length; k++) {
      const a = argv[k]!;
      const long = /^--(?:command|init-command)(?:=([\s\S]*))?$/.exec(a);
      if (long) return long[1] ?? argv[k + 1];
      if (a === '-c' || a === '-C') return argv[k + 1];
      if (/^-[cC]./.test(a)) return a.slice(2);
      if (!a.startsWith('-')) return undefined;
    }
    return undefined;
  }
  if (!SHELLS.test(p)) return undefined;
  // T350 round 3: sh/bash/zsh/dash/ksh grammar: every option first (`-c` is a flag, combined `-ec`, `-o NAME` / `+o
  // NAME` / `-O NAME` take a value, also inside a group: `-eo pipefail`; `--rcfile F`, `--init-file F`), then `--` or
  // `-` may end them; with -c the first operand after that is the code (`bash -c -- 'rm x'`)
  let hasC = false;
  let k = 1;
  for (; k < argv.length; k++) {
    const a = argv[k]!;
    if (a === '--' || a === '-') {
      k++;
      break;
    }
    if (a === '--rcfile' || a === '--init-file') {
      k++;
      continue;
    }
    if (a.startsWith('--')) continue;
    if (/^[-+][A-Za-z]+$/.test(a)) {
      if (a[0] === '-' && a.includes('c')) hasC = true;
      k += (a.slice(1).match(/[oO]/g) ?? []).length;
      continue;
    }
    break;
  }
  return hasC ? argv[k] : undefined;
}

const INTERPRETER = /^(?:python\d*(?:\.\d+)?|pypy\d*|node|nodejs|tsx|ts-node(?:-esm|-script|-cwd|-transpile-only)?|deno|bun|perl|ruby|php|lua|tclsh|rscript|osascript)$/i;

/**
 * Round 4: why a simple command runs code only known at run time, or undefined: a shell or interpreter that reads
 * its program from stdin (`… | sh`, `… | python -`, `bash < file`, `bash -s`), an alias definition, or a git alias set
 * with -c (`git -c alias.x='!rm …' x`).
 */
function dynamicInput(argv: string[], redirs: { op: string; target: string }[], prevSep: string | undefined, code: string | undefined): string | undefined {
  const p = argv[0];
  if (!p) return undefined;
  if (p === 'alias' && argv.slice(1).some((a) => a.includes('='))) return 'an alias definition';
  // round 5: `source <(…)`, `. <(…)`, `source /dev/stdin` with piped or redirected input: the code is that output
  if (p === 'source' || p === '.') {
    const f = argv[1] ?? '';
    if (/^[<>]\(/.test(f)) return `${p} runs the output of a command`;
    if (/^(?:\/dev\/stdin|\/dev\/fd\/\d+|\/proc\/self\/fd\/\d+|-)$/.test(f) && (prevSep === '|' || prevSep === '|&' || redirs.some((r) => /^\d*<(?!<)/.test(r.op)))) return `${p} runs its input`;
    return undefined;
  }
  // (git -c alias.* is analysed by gitCommandSettings, round 6)
  const shell = SHELLS.test(p);
  if (!shell && !INTERPRETER.test(p)) return undefined;
  if (code !== undefined) return undefined;
  const args = argv.slice(1);
  if (!shell && args.some((a) => /^(?:-[A-Za-z]*[ce]|-r|--eval|--print|-p|-Command)$/.test(a))) return undefined; // inline code (spawnedStrings looks at it)
  const operand = args.find((a) => !a.startsWith('-') || a === '-');
  const stdinScript = operand === undefined || operand === '-' || (shell && args.includes('-s'));
  if (!stdinScript) return undefined;
  const fed = prevSep === '|' || prevSep === '|&' || redirs.some((r) => /^\d*<(?!<)/.test(r.op));
  return fed ? `${p} reads its program from its input` : undefined;
}

/** A shell with no -c and no script operand, an interpreter given `-` or nothing, or `source /dev/stdin`: reads its program from stdin. */
function readsProgramFromStdin(argv: string[]): boolean {
  const p = argv[0];
  if (!p) return false;
  if (p === 'source' || p === '.') return /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0|-)$/.test(argv[1] ?? '');
  const shell = SHELLS.test(p);
  if (!shell && !INTERPRETER.test(p)) return false;
  const args = argv.slice(1);
  const operand = args.find((a) => !a.startsWith('-') || a === '-');
  // T349 round 3: an interpreter's script operand /dev/stdin (/dev/fd/0, /proc/self/fd/0) is its input too
  return operand === undefined || operand === '-' || (shell && args.includes('-s')) || /^(?:\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/.test(operand);
}

/** Round 5: environment variables whose value is a program some tool runs (set inline, exported, or via env). */
const CMD_ENV = /^(GIT_PAGER|GIT_SSH|GIT_SSH_COMMAND|GIT_EXTERNAL_DIFF|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND|GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)|PAGER|MANPAGER|EDITOR|VISUAL|LESSOPEN|LESSCLOSE|BROWSER|SYSTEMD_PAGER|BASH_ENV|ENV|PROMPT_COMMAND)=([\s\S]*)$/;

/** git config keys whose value is a command (or decides which program runs). */
const GIT_CMD_KEY = /^(?:core\.(?:pager|sshcommand|fsmonitor|editor|hookspath|askpass|gitproxy)|sequence\.editor|diff\.external|diff\.[^=]+\.(?:command|textconv)|filter\.[^=]+|merge\.[^=]+\.driver|credential\.(?:[^=]+\.)?helper|alias\.[^=]+|pager\.[^=]+|gpg\.(?:[^=]+\.)?program|gpg\.ssh\.defaultkeycommand|trailer\.[^=]+\.(?:command|cmd)|sendemail\.(?:sendmailcmd|smtpserver|tocmd|cccmd)|remote\.[^=]+\.(?:uploadpack|receivepack|vcs)|core\.(?:alternaterefscommand|gitproxy)|uploadpack\.packobjectshook|interactive\.difffilter|ssh\.variant|web\.browser|browser\.[^=]+\.(?:cmd|path)|man\.[^=]+\.(?:cmd|path)|include\.path|includeif\..+)$/i;

/** Round 6: a setting's value is static (no expansion left after quoting): then it is analysed as the command it names. */
const isStatic = (v: string) => !/[$`]/.test(v) && !/^[<>]\(/.test(v);

/** What a command-valued setting runs: `code` to analyse as commands, or `why` it is only known at run time. */
interface SettingEffect {
  why?: string;
  code: string[];
  /** Round 7: git aliases the command defines (name → value as written, `!cmd` or a git subcommand line). */
  aliases?: Map<string, string>;
}

/** git config keys whose value names a file or a whole configuration (not a command): always unknown. */
const GIT_FILE_KEY = /^(?:core\.hookspath|include\.path|includeif\..+|core\.worktree)$/i;

/** The command a git setting runs, for KEY=VALUE (round 6: a static value is checked as that command). */
function gitSettingEffect(key: string, value: string, out: SettingEffect, how: string): void {
  if (!GIT_CMD_KEY.test(key)) return;
  if (GIT_FILE_KEY.test(key) || !isStatic(value)) {
    out.why ??= `${how} ${key} names a program to run`;
    return;
  }
  const v = value.trim();
  if (!v) return;
  if (/^alias\./i.test(key)) {
    out.code.push(v.startsWith('!') ? v.slice(1) : `git ${v}`);
    (out.aliases ??= new Map()).set(key.slice(6).toLowerCase(), v);
  }
  else if (/^credential\./i.test(key)) {
    if (v.startsWith('!')) out.code.push(v.slice(1));
  } else out.code.push(v.replace(/^!/, ''));
}

/**
 * Round 5/6: `git -c KEY=VALUE …` / `git --config-env KEY=ENV`, `git config [opts] KEY VALUE` with a command-valued key,
 * and `ext::` remote URLs. A static value is analysed as the command it names (`core.pager=cat` is `cat`,
 * `core.pager="rm -rf x"` is `rm -rf x`, `alias.p=push` is `git push`); a computed value, a key naming a file
 * (core.hooksPath, include.path) and `--config-env` are unknown.
 */
function gitCommandSettings(argv: string[], raw: string[] = argv.slice(1)): SettingEffect | undefined {
  if (argv[0] !== 'git') return undefined;
  const out: SettingEffect = { code: [] };
  const sub = 1 + gitSubcommandIndex(argv.slice(1));
  for (let k = 1; k < sub; k++) {
    if (argv[k] === '-c' && argv[k + 1]) {
      const [key, ...v] = argv[k + 1]!.split('=');
      gitSettingEffect(key!, v.join('='), out, 'git -c');
    } else if (argv[k] === '--config-env' && argv[k + 1]) {
      const [key] = argv[k + 1]!.split('=');
      if (GIT_CMD_KEY.test(key!)) out.why ??= `git --config-env ${key} names a program to run`;
    }
  }
  // T501: `git config` read by git's parse-options grammar on the words as written (gitConfigWrites: `--glob`, `--fil F`,
  // `-fF`, `--replace` are options, not the key), at every position the subcommand may be (parseGitGlobal)
  for (const at of parseGitGlobal(['git', ...raw]).subs) {
    if (raw[at - 1] !== 'config') continue;
    for (const [key, value] of gitConfigWrites(raw.slice(at)).writes) if (value !== '') gitSettingEffect(key, value, out, 'git config');
  }
  // `ext::CMD` URLs run CMD (when protocol.ext.allow lets them)
  for (const a of argv.slice(1)) if (/^ext::/.test(a)) out.why ??= 'git ext:: URL runs a command';
  return out.why || out.code.length ? { ...out, code: out.code.filter((c) => c.trim()) } : undefined;
}

/** vim ex commands that run a shell or a scripting language. */
const VIM_RUNS = /!|\b(?:sh(?:ell)?|term(?:inal)?|system|systemlist|py(?:thon)?3?|pyx|pydo|lua|luado|perl|perldo|ruby|rubydo|tcl|mzscheme|call|exe(?:cute)?|so(?:urce)?|runtime|r(?:ead)?|w(?:rite)?\s*!|make|grep|lgrep|cscope)\b/i;

/**
 * Round 5/6 (cheap cases of programs whose options run commands): the command a static option value names is analysed
 * (`rsync -e ssh` is `ssh`, `tar --to-command=cat` is `cat`); a computed value, `make --eval` / `-f -`, gdb and expect
 * scripts, and vim/less commands that reach a shell are unknown. vim ex commands such as `-c wq` are fine.
 */
function optionRunsCommand(argv: string[], raw: string[] = argv.slice(1)): SettingEffect | undefined {
  const p = argv[0];
  if (!p) return undefined;
  const out: SettingEffect = { code: [] };
  // zip's short options are not split the canonical way (`-TT` is one option)
  const args = p === 'zip' ? raw : argv.slice(1);
  const value = (names: RegExp, o: string, map: (v: string) => string | undefined = (v) => v) => {
    for (let k = 0; k < args.length; k++) {
      let v: string | undefined;
      const m = /^([^=]+)=([\s\S]*)$/.exec(args[k]!);
      if (m && names.test(m[1]!)) v = m[2];
      else if (names.test(args[k]!)) v = args[k + 1];
      if (v === undefined) continue;
      if (!isStatic(v)) out.why ??= `${p} ${o} runs a command only known at run time`;
      else {
        const c = map(v);
        if (c) out.code.push(c);
      }
    }
  };
  if (/^(?:g|bsd)?tar$/.test(p)) {
    value(/^(?:--to-command|--use-compress-program|--info-script|--new-volume-script|--rsh-command|-I|-F)$/, 'option');
    value(/^--checkpoint-action$/, '--checkpoint-action', (v) => (/^(?:exec|sleep)=/.test(v) ? v.replace(/^\w+=/, '') : undefined));
  } else if (p === 'rsync') value(/^(?:-e|--rsh|--rsync-path)$/, '-e');
  else if (p === 'zip') value(/^(?:-TT|--unzip-command)$/, '-TT');
  else if (/^g?make$/.test(p)) {
    for (const a of args) {
      const m = /^SHELL=([\s\S]*)$/.exec(a);
      if (m) isStatic(m[1]!) ? out.code.push(m[1]!) : (out.why ??= 'make SHELL= runs a program only known at run time');
    }
    if (args.some((a) => /^--eval(?:=|$)/.test(a)) || args.some((a, k) => (a === '-f' || a === '--file' || a === '--makefile') && args[k + 1] === '-')) out.why ??= 'make --eval / -f - runs code from the line or input';
  } else if (/^(?:n?vim?|view|ex|vimdiff|gvim)$/.test(p)) {
    for (let k = 0; k < args.length; k++) {
      const a = args[k]!;
      const v = a === '-c' || a === '--cmd' ? args[k + 1] : /^\+./.test(a) ? a.slice(1) : undefined;
      if (/^(?:-S|-s|-u|-U)$/.test(a)) out.why ??= `${p} ${a} runs a script file`;
      if (v !== undefined && (!isStatic(v) || VIM_RUNS.test(v))) out.why ??= `${p} command option runs a shell or script`;
    }
  } else if (p === 'less') {
    if (args.some((a) => /^\+.*[!|]/.test(a))) out.why ??= 'less +! runs a shell command';
  } else if (p === 'gdb') {
    if (args.some((a) => /^(?:-ex|-x|--command|-eval-command|--eval-command|-iex|-ix)(?:=|$)/.test(a))) out.why ??= 'gdb -ex runs debugger commands (shell included)';
  } else if (p === 'expect') {
    if (args.some((a) => /^-[cf]$/.test(a))) out.why ??= 'expect -c runs a script';
  } else if (p === 'ssh' || p === 'scp' || p === 'sftp') {
    for (let k = 0; k < args.length; k++) {
      const o = args[k] === '-o' ? args[k + 1] : /^-o./.test(args[k]!) ? args[k]!.slice(2) : undefined;
      const m = o ? /^(ProxyCommand|LocalCommand|KnownHostsCommand)[=\s]+([\s\S]*)$/i.exec(o) : null;
      if (m) isStatic(m[2]!) ? out.code.push(m[2]!.replace(/%[a-zA-Z%]/g, 'x')) : (out.why ??= `${p} -o ${m[1]} runs a command only known at run time`);
    }
  }
  return out.why || out.code.length ? out : undefined;
}

const SPAWN_API = /\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*)\b|(?<![\w.$])system\s*[(q"'\[]|\bpopen\s*\(|\bsubprocess\s*\.\s*\w+\s*\(|\bfrom\s+subprocess\s+import\b|\bcommands\.getoutput|\bpty\.spawn|\b__import__\s*\(|\bimportlib\s*\.\s*\w+\s*\(|\bprocess\.(?:binding|_linkedBinding|dlopen)\s*\(|(?<![\w.$])(?:system2|shell)\s*\(|(?<![\w.$])(?:eval|exec)\s*[(q"'\[]|\bcompile\s*\(|\bchild_process\b|\bexec(?:Sync|File\w*|[lv]p?e?)?\s*\(|\bspawn(?:Sync)?\s*\(|\bshell_exec\b|\bpassthru\b|\bproc_open\b|\bpcntl_exec\b|\bIO\.popen\b|\bKernel\.(?:system|exec|spawn)\b|\bProcess\.spawn\b|\bOpen3\b|\bqx\b|%x[({\[<|]|`|\bopen\b[^;]*["']\s*\||\bopen\b[^;]*["']-?\|-?["']|\bos\.execute\b|\bio\.popen\b|\bDeno\.(?:run|Command)\b|\bBun\.(?:spawn\w*|\$)|\bdo shell script\b|\brequire\s*\(\s*["'](?:node:)?(?:child_process|worker_threads|vm)["']|\bvm\.run|\bnew\s+Function\b/;
/** awk also runs commands through `print | "cmd"`, `|&` and `"cmd" | getline`. */
const AWK_SPAWN = /\|\s*["']|\|&|["']\s*\|\s*getline/;

/**
 * Inline interpreter code (`python -c`, `node -e`, `perl -e`, an awk program …) that starts processes, evaluates
 * strings or imports modules dynamically: undefined when it does none of that; otherwise its string literals (round 5:
 * the line is unknown in any case, list-form arguments `['rm','-rf','x']` and `__import__` included; the strings are
 * analysed too so a protected path or a deny rule they name still decides).
 */
function spawnedStrings(argv: string[], stdinCode?: string): string[] | undefined {
  const p = argv[0];
  if (!p) return undefined;
  let code: string | undefined = stdinCode;
  if (/^(?:g|m|n)?awk$/.test(p)) {
    if (argv.includes('-f')) return undefined;
    code = argv.slice(1).find((a, k, rest) => !a.startsWith('-') && !['-F', '-v'].includes(rest[k - 1] ?? ''));
  } else if (INTERPRETER.test(p) && code === undefined) {
    const k = argv.findIndex((a, x) => x > 0 && /^(?:-[A-Za-z]*[ceE]|-r|--eval|--print|-p|-Command|-command|-script)$/.test(a));
    code = k > 0 ? argv[k + 1] : (p === 'deno' || p === 'bun') && argv[1] === 'eval' ? argv[2] : undefined;
    // T335 final review: the attached forms (`--eval=CODE`, `--print=CODE`, python `-cCODE`, perl/ruby `-eCODE`)
    if (code === undefined) {
      for (const a of argv.slice(1)) {
        const m = a.match(/^--(?:eval|print)=([\s\S]+)$/) ?? (/^(?:python|pypy)/i.test(p) ? a.match(/^-[bBdEhiIOPqRsSuvVx]*c([\s\S]+)$/) : /^(?:perl|ruby)$/i.test(p) ? a.match(/^-[a-df-zA-DF-Z]*[eE]([\s\S]+)$/) : null);
        if (m) {
          code = m[1];
          break;
        }
      }
    }
  }
  if (!code || !(SPAWN_API.test(code) || (/awk$/.test(p) && AWK_SPAWN.test(code)))) return undefined;
  const strings = [...code.matchAll(/"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\bq[qxw]?\(([^)]*)\)/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(["'\\])/g, '$1')).filter((x) => x.trim());
  // list-form arguments (`['rm','-rf','x']`): the joined words are a command line too
  for (const list of code.matchAll(/\[\s*((?:["'][^"']*["']\s*,\s*)+["'][^"']*["'])\s*\]/g)) strings.push([...list[1]!.matchAll(/["']([^"']*)["']/g)].map((m) => m[1]).join(' '));
  return strings;
}

/** Programs of the find family, whose `-exec`/`-execdir`/`-ok`/`-okdir` run a command per match. */
export const FIND_PROGRAMS = new Set(['find', 'gfind', 'bfs']);
/** fd runs `-x`/`--exec`/`-X`/`--exec-batch` CMD (all words after it, up to `;`). */
export const FD_PROGRAMS = new Set(['fd', 'fdfind']);

/** The argv lists that a find/fd command line runs per match (program at index 0 of `argv`). */
export function execArgvs(argv: string[], which: 'all' | 'dir' | 'here' = 'all'): string[][] {
  const p = argv[0];
  const out: string[][] = [];
  if (p && FIND_PROGRAMS.has(p)) {
    for (let k = 1; k < argv.length; k++) {
      if (!/^-(?:exec|execdir|ok|okdir)$/.test(argv[k]!)) continue;
      // T341 round 3: -execdir / -okdir run in the found file's directory, -exec / -ok where find runs
      const dir = /dir$/.test(argv[k]!);
      if ((which === 'dir' && !dir) || (which === 'here' && dir)) {
        while (k < argv.length && !(argv[k] === ';' || (argv[k] === '+' && argv[k - 1] === '{}'))) k++;
        continue;
      }
      const run: string[] = [];
      let j = k + 1;
      for (; j < argv.length; j++) {
        const a = argv[j]!;
        if (a === ';' || (a === '+' && argv[j - 1] === '{}')) break;
        run.push(a);
      }
      if (run.length) out.push(run);
      k = j;
    }
  } else if (p && FD_PROGRAMS.has(p)) {
    for (let k = 1; k < argv.length; k++) {
      if (!/^(?:-x|--exec|-X|--exec-batch)$/.test(argv[k]!)) continue;
      const run: string[] = [];
      let j = k + 1;
      for (; j < argv.length && argv[j] !== ';'; j++) run.push(argv[j]!);
      if (run.length) out.push(run);
      k = j;
    }
  }
  return out;
}

function execCommands(argv: string[]): string[] {
  return execArgvs(argv).map((run) => run.map(quoteWord).join(' '));
}

/** `watch [options] CMD…`: watch joins the words and runs them with `sh -c` (or directly with -x; same analysis). */
function watchCode(argv: string[]): string | undefined {
  if (argv[0] !== 'watch') return undefined;
  let k = 1;
  while (k < argv.length && argv[k]!.startsWith('-') && argv[k] !== '-') {
    const a = argv[k]!;
    if (a === '--') {
      k++;
      break;
    }
    k += /^(?:-n|--interval|-q|--equexit)$/.test(a) ? 2 : 1;
  }
  return k < argv.length ? argv.slice(k).join(' ') : undefined;
}

/** T344: programs whose first argument is a subcommand that decides what they do. */
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'gh', 'glab', 'docker', 'podman', 'kubectl', 'helm', 'cargo', 'twine', 'gcloud', 'aws', 'az', 'terraform']);

/**
 * T343: the text of a call of a line-defined function: its body with $1… / $@ / $* replaced by the call's arguments.
 * T440: with the body's own operators (`&&`, `|`, `&`, `( … )`) and compound keywords (`then … fi`, inner `{ … }`), so
 * a `cd` in a backgrounded or piped part stays there; a `NAME ( ) ( … )` body keeps its subshell.
 */
function inlineCall(fns: Map<string, SimpleCommand[]>, name: string, args: string[], depth: number, parenFns: ReadonlySet<string> = new Set()): string {
  const sub = (w: string): string[] => {
    if (w === '$@' || w === '$*' || w === '${@}' || w === '${*}') return args;
    return [w.replace(/\$\{?([1-9])\}?/g, (_m, d: string) => args[Number(d) - 1] ?? '').replace(/\$\{?[@*]\}?/g, args.join(' ')).replace(/\$\{?#\}?/g, String(args.length))];
  };
  const body = fns.get(name) ?? [];
  const paren = parenFns.has(name);
  const parts: string[] = [];
  const op = (o: string) => (o === '\n' ? '\n' : o);
  for (const [k, c] of body.entries()) {
    const first = k === 0;
    const last = k === body.length - 1;
    let head = c.head ?? [];
    // the definition's own words (`function NAME {`, `{`) and its closing `}` are not part of the body
    if (first && !paren) head = head.slice(head.indexOf('{') + 1);
    if (last && !paren && head[0] === '}' && !c.rawArgv?.length) head = head.slice(1);
    // (the first command's operators are the definition's own `( )`)
    if (!first) parts.push(...(c.pre ?? []).map(op));
    const callee = c.rawArgv?.[0];
    if (callee !== undefined && callee === name && !head.length) continue; // the definition's own header
    let text: string;
    if (callee !== undefined && fns.has(callee) && callee !== name && depth < 4) {
      const words = [...head, ...c.rawArgv!].flatMap(sub);
      text = [...head.map(quoteWord), `{ ${inlineCall(fns, callee, words.slice(words.indexOf(callee) + 1), depth + 1, parenFns)}\n}`].join(' ');
    } else {
      const words = [...head, ...(c.rawArgv ?? [])].flatMap(sub);
      const redirs = c.redirs.filter((r) => !/<</.test(r.op) || r.op === '<<<').map((r) => `${r.op}${/&$/.test(r.op) && /^(?:\d+|-)$/.test(r.target) ? '' : ' '}${quoteWord(sub(r.target).join(' '))}`);
      text = [...words.map((w) => (/^(?:[{}!]|then|do|done|fi|else|elif|esac|in|time|coproc)$/.test(w) ? w : quoteWord(w))), ...redirs].join(' ');
    }
    if (text) parts.push(text);
    if (c.sep && !(last && (paren || !head.length))) parts.push(op(c.sep));
  }
  const code = parts.join(' ').replace(/ \n /g, '\n').trim();
  return paren ? `( ${code} )` : code;
}

/** Global options of git that take a value (in the canonical spelling, where `--opt=value` is two words). */
export const GIT_GLOBAL_VALUE: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path', '--attr-source', '--list-cmds']);

/** Index of git's subcommand in `args` (argv after `git`), skipping its global options and their values. */
export function gitSubcommandIndex(args: string[]): number {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    if (args[i] === '--') return i + 1;
    i += GIT_GLOBAL_VALUE.has(args[i]!) ? 2 : 1;
  }
  return i;
}

/** Re-quote a word for the canonical form (only so later quote-aware passes keep it one word). */
function quoteWord(w: string): string {
  if (w === '') return '""';
  // T341 (fuzz): a word with a backslash, a double quote or a backquote keeps its text exactly in single quotes (the
  // double-quote form changed the text of a `$(…)` inside it: `sh -c 'echo "$(r\<newline>m x)"'` run by find -exec,
  // or a function's `sh -c "a[\$(rm"" x)]=1"`, lost their rm)
  if (/[\\"`]/.test(w)) return `'${w.replace(/'/g, `'\\''`)}'`;
  return /[\s;&|<>()"'\\]/.test(w) ? `"${w.replace(/[\\"]/g, '\\$&')}"` : w;
}

/** Canonical forms of a command line; see the module comment. */
export function normalizeCommand(command: string): Normalized {
  const nested: string[] = [];
  const subst: string[] = [];
  const toks = lex(command, subst);
  const kept: string[] = [];
  const resolved: string[] = [];
  const dynamic: string[] = [];
  const execs: string[] = [];
  const commands: SimpleCommand[] = [];
  // Variables assigned earlier on the same line (`R=rm; $R -rf x`), and IFS used as a blank.
  const vars = new Map<string, string>([['IFS', ' ']]);
  // T342 round 3: variables exported earlier on the line (`export GIT_CONFIG=f; g config …`): later commands get them
  const exported = new Map<string, string>();
  /** T477: how many if/while/until/for/case bodies are open at this point of the line. */
  let condDepth = 0;
  /** T479: the line's variables before each open `(`. */
  const varStack: Map<string, string>[] = [];
  const expand = (w: string) => w.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (m, a?: string, b?: string) => vars.get((a ?? b)!) ?? m);
  let cmd: Tok[] = [];
  let prevSep: string | undefined;
  const gitAliases = new Map<string, string>();
  // T347: subshell depth; T343: functions defined on the line (name → the simple commands of the body)
  let paren = 0;
  const fns = new Map<string, SimpleCommand[]>();
  /** T440: functions defined as `NAME ( ) ( … )`: their body runs in a subshell. */
  const parenFns = new Set<string>();
  /** Functions whose body defines functions: their calls are not inlined (unknown). */
  const complexFns = new Set<string>();
  let fnName: string | null = null;
  let fnHeader: string | null = null;
  let fnOpen: { name: string; start: number; depth: number; paren?: number; complex?: boolean } | null = null;
  let pendingOps: string[] = [];
  /** T440: the commands of a function body are marked (they run where the function is called, not here). */
  const defineFn = (name: string, body: SimpleCommand[]) => {
    fns.set(name, body);
    for (const x of body) x.fn = name;
  };
  const flush = (sep?: string) => {
    const s0 = nested.length;
    const x0 = execs.length;
    const u0 = subst.length;
    const wordSubs: string[] = [];
    // words of this simple command, without redirections and their targets
    const words: string[] = [];
    const redirs: string[] = [];
    const rawRedirs: { op: string; target: string }[] = [];
    const heredocs: string[] = [];
    const literalDollar = new Set<number>();
    const literalWords: string[] = [];
    const quotedGlobs: string[] = [];
    for (let k = 0; k < cmd.length; k++) {
      const tk = cmd[k]!;
      if (tk.k === 'redir') {
        if (tk.body !== undefined) heredocs.push(tk.body);
        // T190: a body with no delimiter line may be a `<<` we misread (a shift the lexer did not recognise): its lines
        // are analysed as commands too, so they can only add hits
        if (tk.unterminated && tk.body) nested.push(tk.body);
        const next = cmd[k + 1];
        const tgt = next && next.k === 'word' ? next.v : '';
        if (next && next.k === 'word' && next.qd && /[$`]/.test(next.v)) literalWords.push(next.v);
        if (next && next.k === 'word') {
          k++;
          if (next.subs) wordSubs.push(...next.subs);
        }
        rawRedirs.push({ op: tk.v, target: tgt });
        redirs.push(/&$/.test(tk.v) && /^(?:\d+|-)$/.test(tgt) ? tk.v + tgt : `${tk.v} ${quoteWord(tgt)}`);
      } else if (tk.k === 'word') {
        if (tk.subs) wordSubs.push(...tk.subs);
        // expansion of a known variable is split into words, as the shell does for unquoted ones
        const e = tk.lit ? tk.v : expand(tk.v);
        if (tk.qd) literalDollar.add(words.length);
        if (tk.qd && /[$`]/.test(tk.v)) literalWords.push(tk.v);
        if (tk.qg) quotedGlobs.push(tk.v);
        // T362 round 3: not a variable used in double quotes (`sh -c "$C"`): its value is one word
        words.push(...(e !== tk.v && /\s/.test(e) && !tk.dq ? e.split(/\s+/).filter(Boolean) : [e]));
      }
    }
    if (words.length && words.every((w) => ASSIGN.test(w))) {
      for (const [k, w] of words.entries()) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(w);
        // T443 (fuzz): a value with a literal (quoted) `$` or backquote (`T='${HOME}/x'`) is not expanded again where
        // the variable is used: substituting its text would turn it into `$HOME/x`; the variable stays computed
        if (m && literalDollar.has(k) && /[$`]/.test(m[2]!)) vars.delete(m[1]!);
        // T477 (round 3 campaign): an assignment that may not run (after && or ||, inside if/case/loop bodies or a
        // function body) leaves the variable either way (`true || T=x; mktemp "$T".XXXXXX` uses an empty T): computed
        // T479: in a pipeline element or a background list the assignment happens in a subshell: not here
        else if (m && (prevSep === '&&' || prevSep === '||' || condDepth > 0 || fnOpen || prevSep === '|' || prevSep === '|&' || sep === '|' || sep === '|&' || sep === '&')) vars.delete(m[1]!);
        else if (m) vars.set(m[1]!, m[2]!);
      }
    }
    if (words.length || redirs.length) {
      // every command-position word (wrappers and the real program) gets the canonical program name
      const positions: number[] = [];
      const wfx: WrapperEffects = { code: [], outputs: [], chdir: [] };
      const at = resolveProgram(words, nested, positions, wfx);
      const progAt = new Set(positions);
      // T340 round 3: a wrapper option or operand the grammar cannot place (or a new root) leaves the program unknown
      if (wfx.why) dynamic.push(wfx.why);
      // T344/T363 round 3: words xargs -I/-i/--replace (or parallel's {} forms) fill in from the input are only known at
      // run time: `xargs -I{} git {}` runs a subcommand, `xargs -I{} find {} -delete` a start path, the input chose
      const viaInput = positions.some((k) => k < at && (progName(words[k]!) === 'xargs' || progName(words[k]!) === 'parallel'));
      const reps = [...(wfx.replace ?? []), ...(positions.some((k) => k < at && progName(words[k]!) === 'parallel') ? ['{}'] : [])].filter(Boolean);
      if (viaInput && (reps.length || positions.some((k) => k < at && progName(words[k]!) === 'parallel'))) {
        const parallelForms = positions.some((k) => k < at && progName(words[k]!) === 'parallel') ? /\{\d*(?:\.|\/|\/\/|\/\.|#|%)?\}/g : null;
        for (let k = at; k < words.length; k++) {
          if (words[k] === ':::' || words[k] === '::::') break;
          let w = words[k]!;
          for (const r of reps) w = w.split(r).join(INPUT_WORD);
          if (parallelForms) w = w.replace(parallelForms, INPUT_WORD);
          words[k] = w;
        }
      }
      // round 5: a program path built from the home directory (`$HOME/bin/x`, `${HOME}/x`, `~/x`) is a literal path
      if (words[at] !== undefined) words[at] = words[at]!.replace(/^(?:\$HOME|\$\{HOME\}|~)(?=\/)/, os.homedir());
      const prog = words[at] !== undefined ? progName(words[at]!) : '';
      // round 4: a program from any expansion (`$X`, `${X:-rm}`, `$(…)`) is only known at run time
      if (/[$`]/.test(prog)) dynamic.push(prog);
      // round 5: command-valued environment variables set on the line (GIT_PAGER=…, PAGER=…, EDITOR=…): their value
      // is code some program runs later, so it is analysed, and the rest of the line is unknown
      for (const w of /^(?:export|declare|typeset|readonly|local)$/.test(prog) ? words : words.slice(0, at)) {
        const m = CMD_ENV.exec(w);
        if (!m) continue;
        const [, name, value = ''] = m;
        // round 6: a static value is analysed as the command it names (`GIT_PAGER=cat`, `EDITOR=true`); a computed one,
        // and the variables that name files or whole configurations, are unknown
        if (!isStatic(value) || /^(?:GIT_CONFIG_|BASH_ENV$|ENV$)/.test(name!)) {
          if (value) nested.push(value);
          dynamic.push(`${name} names a program to run`);
        } else if (name === 'BROWSER') nested.push(...value.split(':').filter(Boolean));
        else if (/^LESS(?:OPEN|CLOSE)$/.test(name!)) nested.push(value.replace(/^\|+-?/, '').replace(/%s/g, 'x'));
        else if (value.trim()) nested.push(value);
      }
      const head = words.slice(0, at).map((w, k) => (progAt.has(k) ? progName(w) : w));
      const real = words[at] !== undefined ? [prog, ...expandFlags(prog, words.slice(at + 1))] : [];
      const code = shellCode(real);
      if (code !== undefined) nested.push(code);
      // T440: eval runs its code in this shell
      const here: string[] = [];
      let callBody: string | undefined;
      if (code !== undefined && prog === 'eval') here.push(code);
      const why = dynamicInput(real, rawRedirs, prevSep, code);
      if (why) dynamic.push(why);
      // round 5: a here-string fed to a shell (or to `source /dev/stdin`) is its code: analysed
      const hereString = rawRedirs.find((r) => r.op === '<<<');
      // T349 round 3: an interpreter reading its program from a here-string or here-document (`python3 <<< CODE`,
      // `python3 - <<EOF`, `python3 /dev/stdin <<EOF`) runs that code: it is analysed as inline code (`-c`) is
      let stdinCode: string | undefined;
      const interp = INTERPRETER.test(prog) && !SHELLS.test(prog);
      if (hereString && code === undefined && readsProgramFromStdin(real)) {
        if (interp) stdinCode = hereString.target;
        else {
          nested.push(hereString.target);
          if (prog === 'source' || prog === '.') here.push(hereString.target);
        }
      }
      if (interp && code === undefined && stdinCode === undefined && heredocs.length && readsProgramFromStdin(real)) stdinCode = heredocs[heredocs.length - 1];
      // inline interpreter code that starts processes: unknown (round 5: full stop), its string literals analysed too
      const spawned = spawnedStrings(real, stdinCode);
      if (spawned) {
        dynamic.push(`${prog} code that starts a process`);
        nested.push(...spawned);
      }
      // round 5: git settings and options whose value is a command (core.pager, core.sshCommand, alias.*, …)
      for (const fx of [gitCommandSettings(real, words.slice(at + 1)), optionRunsCommand(real, words.slice(at + 1))]) {
        if (!fx) continue;
        if (fx.why) dynamic.push(fx.why);
        nested.push(...fx.code);
        for (const [k, v] of fx.aliases ?? []) gitAliases.set(k, v);
      }
      // round 7: a git alias (set with -c here or by `git config alias.X` earlier on the line) runs its value followed
      // by the arguments after the alias name: `git -c alias.r='!rm' r -rf build` is `rm -rf build`
      if (prog === 'git') {
        const si = 1 + gitSubcommandIndex(real.slice(1));
        // round 8: follow the whole chain: each non-! step puts its own words in front of the accumulated arguments
        // (`alias.a="b -x"`: a ARGS → b -x ARGS), a ! step runs its value with all of them; a cycle is refused by git
        // the arguments as written (canonical forms split `-rf`, which the alias's program would not see)
        const raw = words.slice(at + 1);
        const ri = gitSubcommandIndex(raw);
        let name = real[si];
        let args = (raw[ri] !== undefined ? raw.slice(ri + 1) : real.slice(si + 1)).map(quoteWord);
        const seen = new Set<string>();
        let expanded = false;
        for (let guard = 0; guard < 32 && name !== undefined; guard++) {
          const alias = gitAliases.get(name.toLowerCase());
          if (alias === undefined) break;
          if (seen.has(name.toLowerCase())) {
            expanded = false; // git: "recursive alias", nothing runs
            break;
          }
          seen.add(name.toLowerCase());
          expanded = true;
          if (alias.startsWith('!')) {
            nested.push([alias.slice(1), ...args].join(' '));
            expanded = false;
            break;
          }
          const parts = alias.trim().split(/\s+/).filter(Boolean);
          name = parts[0];
          args = [...parts.slice(1), ...args];
        }
        if (expanded && name !== undefined) nested.push(['git', name, ...args].join(' '));
      }
      // T094/T134/T187: commands that find -exec, fd -x and watch run (they never pass through the line's own lexing)
      execs.push(...execCommands(real));
      // T341 round 3: what -execdir / -okdir run, analysed in the found files' directories (not where the line is)
      const execdir = FIND_PROGRAMS.has(prog) ? execArgvs(real, 'dir').map((run) => run.map(quoteWord).join(' ')) : [];
      const watched = watchCode(real);
      if (watched !== undefined) nested.push(watched);
      // a here-document is data for the command, not a list of commands, with two exceptions: a shell that reads its
      // script from it (`bash <<EOF`, no -c) runs it, and `$(…)` / backticks in an unquoted body run whatever it is
      for (const body of heredocs) {
        if (SHELLS.test(prog) && code === undefined) nested.push(body);
        // T349 (fuzz): `source /dev/stdin <<EOF` runs the body as shell code; an interpreter reading its program from
        // a here-document (`python3 - <<EOF`) runs code the static check does not read: unknown
        else if (code === undefined && readsProgramFromStdin(real)) {
          if (prog === 'source' || prog === '.') {
            nested.push(body);
            here.push(body);
          }
          else if (!interp) dynamic.push(`${prog} reads its program from a here-document`);
        }
        for (let j = 0; j < body.length; j++) {
          if (body[j] === '\\') j++;
          else if (body[j] === '$' && body[j + 1] === '(') {
            const [, inner, end] = readSubst(body, j);
            subst.push(inner);
            j = end;
          } else if (body[j] === '`') {
            const [, inner, end] = readBacktick(body, j);
            subst.push(inner);
            j = end;
          }
        }
      }
      const wrappers = positions.filter((k) => k < at).map((k) => progName(words[k]!));
      const firstArg = prog === 'git' ? real[1 + gitSubcommandIndex(real.slice(1))] : real.slice(1).find((a) => !a.startsWith('-'));
      const runtimeArgs = wrappers.includes('xargs') || wrappers.includes('parallel') || (firstArg !== undefined && /[$`]/.test(firstArg));
      // T344 (fuzz): a subcommand only known at run time (`git -C . $(echo push)`, `npm ${X:-publish}`) decides what
      // the program does: the line is unknown, as for a computed program name
      if (firstArg !== undefined && /[$`]/.test(firstArg) && SUBCOMMAND_PROGRAMS.has(prog)) dynamic.push(`${prog} subcommand only known at run time (${firstArg})`);
      // … and so is one that xargs / parallel supply from their input (`echo push | xargs git`)
      else if (firstArg === undefined && SUBCOMMAND_PROGRAMS.has(prog) && (wrappers.includes('xargs') || wrappers.includes('parallel'))) dynamic.push(`${prog} subcommand read from its input by ${wrappers.includes('xargs') ? 'xargs' : 'parallel'}`);
      // T343 (fuzz): a call of a function defined earlier on the line runs its body with the call's arguments as
      // $1… / "$@": the body, so substituted, is code this command runs (`f() { git "$@"; }; f push` is `git push`)
      if (fns.has(prog) && fnOpen?.name !== prog) {
        if (complexFns.has(prog)) dynamic.push(`${prog} is a function whose body defines functions`);
        else {
          const body = inlineCall(fns, prog, words.slice(at + 1), 0, parenFns);
          nested.push(body);
          callBody = body;
        }
      }
      const self: SimpleCommand = { argv: real, redirs: rawRedirs, wrappers, head: words.slice(0, at), rawArgv: words[at] !== undefined ? [prog, ...words.slice(at + 1)] : [], ...(sep ? { sep } : {}), ...(runtimeArgs ? { runtimeArgs } : {}), ...(paren ? { sub: paren } : {}) };
      const inner = [...wordSubs, ...subst.slice(u0), ...nested.slice(s0), ...execs.slice(x0).filter((x) => !execdir.includes(x))].filter((x) => x.trim());
      if (execdir.length) self.execdir = execdir;
      if (inner.length) self.inner = inner;
      if (here.some((x) => x.trim())) self.here = here.filter((x) => x.trim());
      if (callBody?.trim()) self.call = callBody;
      if (pendingOps.length) self.pre = pendingOps;
      if (literalWords.length) self.literal = literalWords;
      if (quotedGlobs.length) self.quotedGlob = quotedGlobs;
      if (wfx.outputs.length) self.wrapperWrites = wfx.outputs;
      if (wfx.chdir.length) self.chdir = wfx.chdir;
      if (stdinCode !== undefined) self.stdinCode = stdinCode;
      // T342 round 3: the environment this program gets from the line (exports, then its own assignments and env's)
      if (prog === 'export' || (/^(?:declare|typeset)$/.test(prog) && real.slice(1).some((x) => /^-[a-z]*x/.test(x)))) {
        for (const x of real.slice(1)) {
          const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(x);
          if (m) exported.set(m[1]!, m[2]!);
        }
      }
      const envHere = new Map(exported);
      for (const x of words.slice(0, at)) {
        const m = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(x);
        if (m) envHere.set(m[1]!, m[2]!);
      }
      if (envHere.size) self.env = Object.fromEntries(envHere);
      pendingOps = [];
      commands.push(self);
      trackFunction(words, at, sep);
      // T477: compound commands open and close around later commands (their bodies may not run)
      for (const k of [...positions, at]) {
        const w = words[k];
        if (w === undefined) continue;
        if (/^(?:if|while|until)$/.test(w) || (k === at && /^(?:for|select|case)$/.test(w))) condDepth++;
        else if (/^(?:fi|done|esac)$/.test(w)) condDepth = Math.max(0, condDepth - 1);
      }
      // (the canonical forms keep xargs' replacement string as `{}`: they are text for the prefilter's patterns)
      const shownWord = (w: string) => quoteWord(w.split(INPUT_WORD).join('{}'));
      kept.push([...head, ...real].map(shownWord).concat(redirs).join(' '));
      resolved.push(real.map(shownWord).concat(redirs).join(' '));
    }
    else {
      trackFunction(words, 0, sep);
      // T440: an operator with no simple command before it (`) &`, `; (`): kept for the next command
      if (sep) pendingOps.push(sep);
    }
    if (sep) {
      kept.push(sep);
      resolved.push(sep);
    }
    prevSep = sep;
    cmd = [];
  };
  /**
   * T343: follow function definitions in the flat list of simple commands: `NAME ( ) {…}`, `NAME ( ) (…)`,
   * `function NAME [( )] {…}`. A body ends at its matching `}` (or `)`); then calls of NAME are inlined.
   */
  function trackFunction(words: string[], at: number, sep: string | undefined): void {
    const index = commands.length - (words.length ? 1 : 0);
    if (fnOpen) {
      // a definition inside the body (`f() { g() { …; }; g; }`): the body is not inlined
      if ((sep === '(' && /^[A-Za-z_][\w.:-]*$/.test(words[words.length - 1] ?? '')) || words.includes('function')) fnOpen.complex = true;
      if (fnOpen.paren !== undefined) {
        if (sep === ')' && paren - 1 === fnOpen.paren) {
          defineFn(fnOpen.name, commands.slice(fnOpen.start));
          parenFns.add(fnOpen.name);
          if (fnOpen.complex) complexFns.add(fnOpen.name);
          fnOpen = null;
        }
        return;
      }
      for (const w of words.slice(0, Math.max(at, words.length && /^[{}]$/.test(words[words.length - 1]!) ? words.length : at))) {
        if (w === '{') fnOpen.depth++;
        else if (w === '}') fnOpen.depth--;
      }
      if (fnOpen.depth <= 0) {
        defineFn(fnOpen.name, commands.slice(fnOpen.start, index + 1));
        if (fnOpen.complex) complexFns.add(fnOpen.name);
        fnOpen = null;
      }
      return;
    }
    if (fnHeader) {
      const name = fnHeader;
      fnHeader = null;
      if (words[0] === '{') {
        fnOpen = { name, start: index, depth: 0 };
        return trackFunction(words, at, sep);
      }
      if (!words.length && sep === '(') {
        fnOpen = { name, start: commands.length, depth: 0, paren };
        return;
      }
    }
    if (fnName !== null) {
      const name = fnName;
      fnName = null;
      if (!words.length && sep === ')') {
        fnHeader = name;
        return;
      }
    }
    // (a definition may open a group or follow a keyword: `{ f() { …; }; f; }`, `then f() …`)
    let lead = 0;
    while (lead < words.length - 1 && /^(?:\{|then|do|else|elif|if|while|until|!|coproc|time)$/.test(words[lead]!)) {
      // `coproc NAME { …`: the coprocess's name is not a function name
      if (words[lead] === 'coproc' && words[lead + 2] === '{' && /^[A-Za-z_]\w*$/.test(words[lead + 1] ?? '')) lead++;
      lead++;
    }
    const kw = words[lead] === 'function';
    const nameAt = lead + (kw ? 1 : 0);
    const name = words[nameAt];
    if (name === undefined || !/^[A-Za-z_][\w.:-]*$/.test(name)) return;
    if (words.length === nameAt + 1 && sep === '(') fnName = name;
    else if (kw && words.length === nameAt + 1) fnHeader = name; // `function NAME` then `{` on the next line
    else if (kw && words[nameAt + 1] === '{') {
      fnOpen = { name, start: index, depth: 0 };
      trackFunction(words.slice(nameAt + 1), Math.max(0, at - nameAt - 1), sep);
    }
  }
  for (const tk of toks) {
    if (tk.k === 'op') {
      flush(tk.v);
      // T479 (round 3 campaign): variables assigned inside `( … )` do not outlive it
      if (tk.v === '(') {
        paren++;
        varStack.push(new Map(vars));
      } else if (tk.v === ')') {
        paren = Math.max(0, paren - 1);
        const back = varStack.pop();
        if (back) {
          vars.clear();
          for (const [k, v] of back) vars.set(k, v);
        }
      }
    } else cmd.push(tk);
  }
  flush();
  const join = (parts: string[]) => parts.join(' ').replace(/\s+/g, ' ').trim();
  return { commands, kept: join(kept), resolved: join(resolved), shell: nested.filter((n) => n.trim()), subst: subst.filter((n) => n.trim()), dynamic, execs: execs.filter((n) => n.trim()), ...(pendingOps.length ? { trailing: pendingOps } : {}) };
}

/**
 * T440: what bash's subshells do to the state a `cd` changes. Before command `i` (and, at index `commands.length`, after
 * the last one) the state is `restore`d to what it was before command `to`, or (`merge`) may also be that.
 *
 * Bash runs these in a subshell, so a `cd` in them moves the rest of THAT part and nothing after it:
 *  - an asynchronous list: the whole and-or list before a `&` (`cd x && make &`, `{ cd x; y; } &`, `if …; fi &`);
 *  - every element of a pipeline (`cd x | y`, `a | { cd x; y; }`); the last one only without `shopt -s lastpipe`
 *    (with it, the shell may stay there: merge);
 *  - `( … )`, and a `coproc` command;
 * and a function's body does not run where it is defined at all (its call runs it: see SimpleCommand.call).
 * A `cd` in a group `{ … }`, `if`, `while`, `for`, `case` (in the foreground) moves everything after it.
 */
export type ScopeKind = 'restore' | 'merge' | 'fork' | 'loop';
export function scopeActions(n: Pick<Normalized, 'commands' | 'trailing'>, command = ''): { kind: ScopeKind; to: number }[][] {
  const cs = n.commands;
  const lastpipe = /\blastpipe\b/.test(command);
  // T347 round 3: `cond` frames (if/elif/else, while/until/for/select bodies, case arms) may or may not run their body
  type Frame = { kind: 'top' | 'paren' | 'group' | 'case'; entry: number; listStart: number; elemStart: number; pipe: boolean; async: boolean; lastOp?: string; cond?: 'if' | 'loop' };
  const frames: Frame[] = [{ kind: 'top', entry: 0, listStart: 0, elemStart: 0, pipe: false, async: false }];
  const out: { kind: ScopeKind; to: number }[][] = Array.from({ length: cs.length + 1 }, () => []);
  const top = () => frames[frames.length - 1]!;
  const startElement = (F: Frame, i: number) => {
    if (F.lastOp === '&&' || F.lastOp === '||') F.elemStart = i;
    else if (F.lastOp === '|' || F.lastOp === '|&') F.elemStart = i;
    else F.listStart = F.elemStart = i;
    F.pipe = F.lastOp === '|' || F.lastOp === '|&';
    F.async = false;
    F.lastOp = undefined;
  };
  const doOp = (o: string, i: number) => {
    const acts = out[i]!;
    const F = top();
    if (o === '(') {
      startElement(F, i);
      frames.push({ kind: 'paren', entry: i, listStart: i, elemStart: i, pipe: false, async: false });
      return;
    }
    if (o === ')') {
      if (F.kind === 'case') {
        F.lastOp = undefined; // a case pattern's `)`: a new list starts
        // T347 round 3: each arm starts from the state before `case`; the arms before it are possibilities too
        acts.push({ kind: 'fork', to: F.entry });
        return;
      }
      if (F.kind !== 'paren') return; // (unbalanced: nothing to close)
      endElement(F, acts, ';');
      frames.pop();
      acts.push({ kind: 'restore', to: F.entry });
      return;
    }
    endElement(F, acts, o);
  };
  const endElement = (F: Frame, acts: { kind: ScopeKind; to: number }[], o: string) => {
    const piped = o === '|' || o === '|&';
    if (F.pipe) acts.push({ kind: lastpipe && !piped ? 'merge' : 'restore', to: F.elemStart });
    else if (F.async || piped) acts.push({ kind: 'restore', to: F.elemStart });
    if (o === '&') acts.push({ kind: 'restore', to: F.listStart });
    F.pipe = false;
    F.async = false;
    F.lastOp = o;
  };
  // T347 round 3: the end of a compound command: a body that may not have run (if without a taken branch, a loop that ran
  // zero times, a case with no matching arm) leaves the state before it possible too; a loop may also have run twice
  const closeFrame = (i: number) => {
    const F = top();
    if (F.kind !== 'group' && F.kind !== 'case') return;
    frames.pop();
    if (F.cond === 'if' || F.kind === 'case') out[i]!.push({ kind: 'merge', to: F.entry });
    else if (F.cond === 'loop') out[i]!.push({ kind: 'loop', to: F.entry });
  };
  let fnStart = -1;
  for (const [i, c] of cs.entries()) {
    const prev = cs[i - 1];
    // a function body ends: back to the state before it (defining a function runs nothing)
    if (prev?.fn !== undefined && prev.fn !== c.fn && fnStart >= 0) {
      out[i]!.push({ kind: 'restore', to: fnStart });
      fnStart = -1;
    }
    if (c.fn !== undefined && prev?.fn !== c.fn) fnStart = i;
    for (const o of [...(prev?.sep !== undefined ? [prev.sep] : []), ...(c.pre ?? [])]) doOp(o, i);
    const head = c.head ?? [];
    const closerOnly = (!c.argv.length || (c.argv.length === 1 && c.argv[0] === 'esac')) && [...head, ...c.argv].length > 0 && [...head, ...c.argv].every((w) => /^(?:\}|fi|done|esac)$/.test(w));
    if (closerOnly) {
      for (const _w of [...head, ...c.argv]) closeFrame(i);
      continue;
    }
    startElement(top(), i);
    for (const [k, w] of head.entries()) {
      if (w === 'coproc') top().async = true;
      else if (w === '{' || w === 'if' || w === 'while' || w === 'until') {
        frames.push({ kind: 'group', entry: i, listStart: i, elemStart: i, pipe: false, async: false, ...(w === '{' ? {} : { cond: w === 'if' ? ('if' as const) : ('loop' as const) }) });
      } else if (/^(?:then|do|else|elif)$/.test(w)) {
        top().lastOp = undefined;
        // T347 round 3: an else/elif branch starts from the state before `if` (the branch before it is a possibility)
        if ((w === 'else' || w === 'elif') && top().cond === 'if') out[i]!.push({ kind: 'fork', to: top().entry });
      } else if (/^(?:\}|fi|done|esac)$/.test(w)) closeFrame(i);
      void k;
    }
    if (c.argv[0] === 'for' || c.argv[0] === 'select') frames.push({ kind: 'group', entry: i, listStart: i, elemStart: i, pipe: false, async: false, cond: 'loop' });
    else if (c.argv[0] === 'case') frames.push({ kind: 'case', entry: i, listStart: i, elemStart: i, pipe: false, async: false });
  }
  // after the last command: its separator and the operators after it
  const end = cs.length;
  if (fnStart >= 0) out[end]!.push({ kind: 'restore', to: fnStart });
  for (const o of [...(cs.at(-1)?.sep !== undefined ? [cs.at(-1)!.sep!] : []), ...(n.trailing ?? [])]) doOp(o, end);
  const last = out[end]!;
  // (at the very end the last element of a pipeline or a coproc still ends)
  const F = top();
  if (F.pipe || F.async) last.push({ kind: F.pipe && lastpipe ? 'merge' : 'restore', to: F.elemStart });
  return out.map((acts, i) => acts.filter((a) => a.to < i || i === end));
}

/**
 * T345/T357 round 3: bash brace expansion, counted BEFORE anything is expanded. A word is parsed once into literal
 * parts, comma lists (`{a,b}`, nested, `x{,.bak}`) and sequence expressions (`{a..z}`, `{01..10}`, `{1..9..2}`,
 * `{z..a}`); the number of words is the product of the parts' counts (a sum for a list), computed without expanding,
 * so a short line of nested braces costs nothing. Up to BRACE_CAP words the expansion is exact; past it there is no
 * expansion at all (braceWords gives null) and the callers treat the word as only known at run time: a list is
 * never silently truncated.
 */
export const BRACE_CAP = 256;

type BraceNode = { k: 'lit'; s: string } | { k: 'alt'; alts: BraceNode[][] } | { k: 'seq'; n: number; at: (i: number) => string };

/** The `}` matching the `{` at `i` (escapes and `${…}` respected), or -1. */
function braceClose(w: string, i: number): number {
  let depth = 0;
  for (let j = i; j < w.length; j++) {
    const c = w[j];
    if (c === '\\') j++;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return j;
  }
  return -1;
}

/** A sequence expression's body (`a..z`, `-3..12..3`, `01..10`), as bash expands it, or undefined. */
function braceSequence(body: string): { n: number; at: (i: number) => string } | undefined {
  const num = /^([+-]?\d+)\.\.([+-]?\d+)(?:\.\.([+-]?\d+))?$/.exec(body);
  if (num) {
    const a = Number(num[1]);
    const b = Number(num[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return undefined;
    const step = Math.abs(Number(num[3] ?? 1)) || 1;
    const n = Math.floor(Math.abs(b - a) / step) + 1;
    const dir = b >= a ? 1 : -1;
    // zero padding: either end written with a leading zero pads every word to the longer width
    const pad = /^[+-]?0\d/.test(num[1]!) || /^[+-]?0\d/.test(num[2]!) ? Math.max(num[1]!.length, num[2]!.length) : 0;
    return {
      n,
      at: (i) => {
        const v = a + dir * step * i;
        const s = String(Math.abs(v)).padStart(pad - (v < 0 ? 1 : 0), '0');
        return v < 0 ? `-${s}` : s;
      },
    };
  }
  const ch = /^([^\\])\.\.([^\\])(?:\.\.([+-]?\d+))?$/u.exec(body);
  if (ch) {
    const a = ch[1]!.codePointAt(0)!;
    const b = ch[2]!.codePointAt(0)!;
    const step = Math.abs(Number(ch[3] ?? 1)) || 1;
    const dir = b >= a ? 1 : -1;
    return { n: Math.floor(Math.abs(b - a) / step) + 1, at: (i) => String.fromCodePoint(a + dir * step * i) };
  }
  return undefined;
}

/** Parse `w[from, to)` into brace nodes. */
function braceParse(w: string, from = 0, to = w.length): BraceNode[] {
  const out: BraceNode[] = [];
  let lit = '';
  const flush = () => {
    if (lit) out.push({ k: 'lit', s: lit });
    lit = '';
  };
  for (let i = from; i < to; i++) {
    const c = w[i]!;
    if (c === '\\' && i + 1 < to) {
      lit += c + w[i + 1];
      i++;
      continue;
    }
    // `${…}` is a parameter expansion, not a brace list
    if (c === '$' && w[i + 1] === '{') {
      const e = braceClose(w, i + 1);
      if (e < 0 || e >= to) {
        lit += w.slice(i, to);
        break;
      }
      lit += w.slice(i, e + 1);
      i = e;
      continue;
    }
    if (c !== '{') {
      lit += c;
      continue;
    }
    const e = braceClose(w, i);
    if (e < 0 || e >= to) {
      lit += c;
      continue;
    }
    const body = w.slice(i + 1, e);
    const seq = braceSequence(body);
    if (seq) {
      flush();
      out.push({ k: 'seq', ...seq });
      i = e;
      continue;
    }
    // top-level commas of the body
    const cuts: number[] = [];
    let d = 0;
    for (let j = i + 1; j < e; j++) {
      const x = w[j];
      if (x === '\\') j++;
      else if (x === '$' && w[j + 1] === '{') {
        const ee = braceClose(w, j + 1);
        if (ee > 0 && ee < e) j = ee;
      } else if (x === '{') d++;
      else if (x === '}') d--;
      else if (x === ',' && d === 0) cuts.push(j);
    }
    if (!cuts.length) {
      // `{x}` is literal braces around whatever the inside expands to (`{{a,b}}` is `{a}` `{b}`)
      lit += '{';
      flush();
      out.push(...braceParse(w, i + 1, e));
      lit = '}';
      i = e;
      continue;
    }
    flush();
    const bounds = [i, ...cuts, e];
    out.push({ k: 'alt', alts: bounds.slice(0, -1).map((b, k) => braceParse(w, b + 1, bounds[k + 1]!)) });
    i = e;
  }
  flush();
  return out;
}

/** The number of words the nodes expand to (saturated: never more than `limit` + 1). */
function braceCountOf(nodes: BraceNode[], limit: number): number {
  let n = 1;
  for (const x of nodes) {
    const m = x.k === 'lit' ? 1 : x.k === 'seq' ? x.n : x.alts.reduce((s, a) => Math.min(limit + 1, s + braceCountOf(a, limit)), 0);
    n = Math.min(limit + 1, n * m);
    if (n === 0) return 0;
  }
  return n;
}

function braceWordsOf(nodes: BraceNode[]): string[] {
  let acc = [''];
  for (const x of nodes) {
    const forms = x.k === 'lit' ? [x.s] : x.k === 'seq' ? Array.from({ length: x.n }, (_, i) => x.at(i)) : x.alts.flatMap(braceWordsOf);
    acc = acc.flatMap((p) => forms.map((f) => p + f));
  }
  return acc;
}

/** The number of words bash's brace expansion makes of `w` (at most `limit` + 1, counted without expanding). */
export function braceCount(w: string, limit = BRACE_CAP): number {
  if (!w.includes('{')) return 1;
  return braceCountOf(braceParse(w), limit);
}

/** The words bash's brace expansion makes of `w`, exactly; null when there are more than `cap`. */
export function braceWords(w: string, cap = BRACE_CAP): string[] | null {
  if (!w.includes('{')) return [w];
  const nodes = braceParse(w);
  if (braceCountOf(nodes, cap) > cap) return null;
  return braceWordsOf(nodes);
}

/**
 * Brace expansion for callers that need words: exact up to the cap; past it, the word itself and BRACE_UNKNOWN (an
 * expansion: a target only known at run time), never a truncated list.
 */
export function braceExpand(w: string, cap = BRACE_CAP): string[] {
  return braceWords(w, cap) ?? [w, BRACE_UNKNOWN];
}

/** What a brace expansion past the cap stands for (has a `$`: computed at run time for every check). */
export const BRACE_UNKNOWN = '${__brace_expansion_past_the_cap__}';
