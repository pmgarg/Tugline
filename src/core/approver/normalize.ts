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
import { gitConfigWrites, gitProgramOptions, parseGitGlobal } from './gitConfigKeys.js';
import { sedEffects } from './sedScript.js';
import { canonLongOptions, sqliteEffects } from './optionGrammar.js';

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
  /** T471 final review: for `history`, the file $HISTFILE names here (as the line sets it, or `$HISTFILE`). */
  histfile?: string;
}

/** T344/T363 round 3: what a word xargs -I / parallel fills in from its input stands for (an expansion: run time). */
export const INPUT_WORD = '${__xargs_input__}';
/** T362 final review: put in front of an unquoted expansion whose splitting a line IFS changed (a word only known at run time). */
export const IFS_SPLIT = '${__split_by_a_line_IFS__}';

/**
 * Final review (false prompts of T477's fail-closed reading): the value of `$(mktemp [options] [TEMPLATE])` (or
 * backquotes) with literal words: a new file (or `-d` directory) in the temp directory (-p DIR / --tmpdir=DIR, or the
 * TEMPLATE's own directory with neither -t nor -p), its X's replaced by letters and digits (never a `/`). Undefined for
 * anything else, and when the line sets TMPDIR.
 */
export function mktempValue(value: string, line: string): string | undefined {
  const m = /^(?:\$\(\s*mktemp((?:\s+[^\s$`;|&()<>'"\\]+)*)\s*\)|`\s*mktemp((?:\s+[^\s$`;|&()<>'"\\]+)*)\s*`)$/.exec(value);
  if (!m || /\bTMPDIR\b/.test(line)) return undefined;
  const words = (m[1] ?? m[2] ?? '').trim().split(/\s+/).filter(Boolean);
  let dir: string | undefined;
  let t = false;
  let template: string | undefined;
  for (let k = 0; k < words.length; k++) {
    const w = words[k]!;
    if (w === '-p' || w === '--tmpdir') dir = words[++k];
    else if (w.startsWith('--tmpdir=')) dir = w.slice(9);
    else if (/^-p./.test(w)) dir = w.slice(2);
    else if (w === '-t') t = true;
    else if (/^-[dqu]+$|^--(?:directory|quiet|dry-run)$/.test(w)) continue;
    else if (w.startsWith('--suffix=')) continue;
    else if (w.startsWith('-')) return undefined;
    else if (template === undefined) template = w;
    else return undefined;
  }
  if (dir === undefined && template !== undefined && template.includes('/') && !t) return template;
  if (template !== undefined && template.includes('/')) return undefined;
  const base = dir ?? (os.tmpdir() || '/tmp');
  if (/[$`~]/.test(base)) return undefined;
  return path.join(base, template ?? 'tmp.XXXXXXXXXX');
}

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
/** Shell program names (final review, T340: rbash/rksh/rzsh are the restricted bash/ksh/zsh, and run `-c` the same). */
export const SHELLS = /^(?:r?(?:ba|z|k)|da|fi|c|tc|mk|lk|ok|lok|po|a|y|)sh$|^bash\d[\d.]*$/;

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
    } else if (p === 'env' || p === 'genv') {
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
      // T344 final review: GNU parallel joins its command words and runs the line through $SHELL, with each argument
      // (shell-quoted) in place of {} (or appended); with no command the arguments, or its input lines, ARE the
      // commands. With literal `:::` arguments every line it runs is built and analysed as code; arguments from its
      // input (or `::::` files) keep the program and its words (xargs' analysis: the input words only known at run
      // time); commands from its input, computed arguments or templates this check does not model are unknown.
      const before = fx.replace?.length ?? 0;
      const j = skipWrapper(t, i, fx);
      const opts = t.slice(i + 1, j < 0 ? t.length : j);
      const reps = (fx.replace ?? []).slice(before);
      const sep = j < 0 ? -1 : t.findIndex((x, k) => k >= j && /^(?::::?\+?|::::\+?)$/.test(x));
      const cmd = j < 0 ? [] : t.slice(j, sep < 0 ? undefined : sep);
      if (!cmd.length && sep < 0) {
        fx.why ??= 'parallel runs the lines of its input as commands';
        return i;
      }
      if (sep < 0) {
        // arguments from the input: the program and its words, as xargs (a one-word command with blanks: its shell)
        if (cmd.length === 1 && /\s/.test(cmd[0]!)) {
          nested.push(cmd[0]!);
          return i;
        }
        i = j;
        continue;
      }
      const groups: { link: boolean; args: string[] }[] = [];
      for (let k = sep; k < t.length; k++) {
        const x = t[k]!;
        if (/^:{3,4}\+?$/.test(x)) groups.push({ link: x.endsWith('+'), args: [] });
        else groups.at(-1)!.args.push(x);
        if (/^::::/.test(x)) fx.why ??= 'parallel reads its arguments from a file (::::)';
      }
      if (opts.some((o) => /^-(?:[mXqNnLCEe]|-(?:xargs|quote|colsep|max-args|max-replace-args|max-lines|eof|shellquote|pipe|pipepart|block|recstart|recend|regexp|trim|header|tagstring|plus|tmux)\b)/.test(o))) fx.why ??= 'parallel builds its command lines with options this check does not model';
      if (groups.some((g) => g.args.some((a) => /[$`]/.test(a)))) fx.why ??= 'parallel arguments only known at run time';
      // the argument combinations (a cartesian product; `:::+` links a group to the one before it)
      let combos: string[][] = [[]];
      for (const g of groups) {
        if (g.link && combos.length > 1) combos = combos.map((c, k) => [...c, g.args[k] ?? '']);
        else combos = combos.flatMap((c) => g.args.map((a) => [...c, a]));
        if (combos.length > 64) break;
      }
      if (combos.length > 64) fx.why ??= 'parallel runs more command lines than this check follows';
      const template = cmd.join(' ');
      if (/\{=/.test(template)) fx.why ??= 'parallel {= perl expressions =} compute the command at run time';
      const q = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
      const forms = (a: string): Record<string, string> => {
        const base = a.replace(/^.*\//, '');
        const noext = (x: string) => x.replace(/\.[^./]*$/, '');
        return { '': a, '.': noext(a), '/': base, '//': a.includes('/') ? a.replace(/\/[^/]*$/, '') || '/' : '.', '/.': noext(base) };
      };
      if (!fx.why)
        for (const [n, c] of combos.slice(0, 64).entries()) {
          if (!cmd.length) {
            nested.push(c.join(' '));
            continue;
          }
          let line = template;
          let used = false;
          for (const r of reps) if (line.includes(r)) (line = line.split(r).join(q(c.join(' ')))), (used = true);
          line = line.replace(/\{(\d*)(\.|\/|\/\/|\/\.)?\}|\{#\}|\{%\}/g, (m, d?: string, f?: string) => {
            used = true;
            if (m === '{#}') return String(n + 1);
            if (m === '{%}') return '1';
            const a = d ? c[Number(d) - 1] ?? '' : c.join(' ');
            return q(forms(a)[f ?? '']!);
          });
          nested.push(used ? line : `${line} ${c.map(q).join(' ')}`);
        }
      return i;
    } else if (p === 'gdb') {
      // final review (T340): `gdb --args PROG ARGS` runs PROG ARGS; `gdb PROG …` may run its program operand (a `run`
      // read from its input or a script): unknown
      const a = t.indexOf('--args', i + 1);
      if (a > i && a + 1 < t.length) {
        i = a + 1;
        continue;
      }
      if (t.slice(i + 1).some((x) => !x.startsWith('-'))) fx.why ??= 'gdb may run its program operand (debugger commands from its input or a script)';
      return i;
    } else if (p === 'lldb') {
      // final review (T340): `lldb [options] [--] PROG ARGS` debugs PROG ARGS (and runs it on `run`): PROG is the
      // program; debugger commands given on the line (-o/-O/-s/-S/-k/-K, --one-line …) may run a shell: unknown
      let j = i + 1;
      for (; j < t.length; j++) {
        const x = t[j]!;
        if (x === '--') {
          j++;
          break;
        }
        if (!x.startsWith('-')) break;
        if (/^-[oOsSkKfacpnwLxXbQ]$|^--(?:one-line|source|one-line-before-file|source-before-file|one-line-on-crash|source-on-crash|file|arch|core|attach-pid|attach-name|script-language|python-path)$/.test(x)) {
          if (/^-[oOsSkK]$|^--(?:one-line|source)/.test(x)) fx.why ??= `lldb ${x} runs debugger commands (a shell included)`;
          if (/^-[oOsSkKfacpnwLx]$|^--(?:one-line|source|one-line-before-file|source-before-file|one-line-on-crash|source-on-crash|file|arch|core|attach-pid|attach-name|script-language)$/.test(x)) j++;
          continue;
        }
        if (/^--?[\w-]+=/.test(x) || /^-[A-Za-z]$|^--[\w-]+$/.test(x)) {
          if (/^--?(?:one-line|source|o|O|s|S|k|K)\b/.test(x)) fx.why ??= `lldb ${x} runs debugger commands (a shell included)`;
          continue;
        }
      }
      if (j >= t.length) return i;
      i = j;
    } else if (p === 'nix-shell') {
      // final review (T340): `nix-shell … --run CODE` / `--command CODE` runs CODE in a shell
      for (let k = i + 1; k < t.length; k++) if ((t[k] === '--run' || t[k] === '--command') && t[k + 1] !== undefined) nested.push(t[k + 1]!);
      return i;
    } else if (p === 'sg') {
      // final review (T340): `sg [-] GROUP [-c] COMMAND`: /bin/sh -c COMMAND as that group
      let k = i + 1;
      if (t[k] === '-') k++;
      k++;
      if (t[k] === '-c') k++;
      if (t[k] !== undefined) nested.push(t.slice(k).join(' '));
      return i;
    } else if (p === 'hyperfine') {
      // final review (T340): hyperfine runs every operand as a shell command (and --prepare/--setup/--cleanup/--conclude
      // values); --export-*/--output FILE write; with parameters (-L/-P/-D) the commands are templates: unknown
      for (let k = i + 1; k < t.length; k++) {
        const x = t[k]!;
        const eq = /^(--[\w-]+)=([\s\S]*)$/.exec(x);
        const name = eq ? eq[1]! : x;
        const val = eq ? eq[2] : t[k + 1];
        if (/^(?:-p|--prepare|-s|--setup|-c|--cleanup|--conclude)$/.test(name)) {
          if (val !== undefined) nested.push(val);
          if (!eq) k++;
        } else if (/^--export-(?:json|csv|markdown|asciidoc|orgmode)$/.test(name)) {
          if (val !== undefined) fx.outputs.push({ path: val, by: `hyperfine ${name}` });
          if (!eq) k++;
        } else if (name === '--output') {
          if (val !== undefined && !/^(?:null|pipe|inherit)$/.test(val)) fx.outputs.push({ path: val, by: 'hyperfine --output' });
          if (!eq) k++;
        } else if (/^(?:-L|--parameter-list|-P|--parameter-scan|-D|--parameter-step-size)$/.test(name)) {
          fx.why ??= 'hyperfine runs command templates filled in at run time (parameters)';
          if (!eq) k += name === '-D' || name === '--parameter-step-size' ? 1 : name === '-L' || name === '--parameter-list' ? 2 : 3;
        } else if (/^(?:-n|--command-name|-w|--warmup|-r|--runs|-m|--min-runs|-M|--max-runs|-S|--shell|--style|--sort|-u|--time-unit|--input|--reference)$/.test(name)) {
          if (name === '--reference' && val !== undefined) nested.push(val);
          if (!eq) k++;
        } else if (/^(?:-N|-i|--ignore-failure|--show-output|-h|--help|-V|--version)$/.test(name) || /^-[Ni]+$/.test(x)) continue;
        else if (x.startsWith('-')) fx.why ??= `hyperfine option ${name} is not one this check knows`;
        else nested.push(x);
      }
      return i;
    } else if (p === 'bwrap' || p === 'tmux' || p === 'screen' || p === 'at' || p === 'batch') {
      // final review (T340): programs that run a command in another mount namespace (bwrap) or later and elsewhere (a
      // tmux/screen session, at/batch jobs): unknown when they are given one
      const rest = t.slice(i + 1);
      const runs = p === 'bwrap' ? rest.length > 0 : p === 'tmux' ? rest.some((x) => /^(?:new-session|new|new-window|neww|split-window|splitw|respawn-pane|respawnp|respawn-window|respawnw|run-shell|run|send-keys|send|if-shell|if|pipe-pane|pipep|display-popup|popup|source-file|source|command-prompt)$/.test(x)) : p === 'screen' ? rest.some((x) => !x.startsWith('-') || x === '-X') : !rest.some((x) => /^-[lrc]$|^-V$/.test(x));
      if (runs) fx.why ??= `${p} runs a command ${p === 'bwrap' ? 'under its own mounts' : 'later, outside this command'}`;
      return i;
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
    if ((f === '-' || descriptorOf(f) !== undefined) && (prevSep === '|' || prevSep === '|&' || redirs.some((r) => /^\d*<(?!<)/.test(r.op)))) return `${p} runs its input`;
    return undefined;
  }
  // (git -c alias.* is analysed by gitCommandSettings, round 6)
  const shell = SHELLS.test(p);
  if (!shell && !INTERPRETER.test(p)) return undefined;
  if (code !== undefined) return undefined;
  const args = argv.slice(1);
  if (!shell && args.some((a) => /^(?:-[A-Za-z]*[ce]|-r|--eval|--print|-p|-Command)$/.test(a))) return undefined; // inline code (spawnedStrings looks at it)
  // (T349 contain round: the operand by the program's own grammar, `python3 -X dev -` included)
  if (!readsProgramFromStdin(argv)) return undefined;
  const fed = prevSep === '|' || prevSep === '|&' || redirs.some((r) => /^\d*<(?!<)/.test(r.op));
  return fed ? `${p} reads its program from its input` : undefined;
}

/**
 * T349 final review: the script operand of a shell, an interpreter or `source` / `.` (the file it reads its program
 * from), or undefined when it runs inline code (`-c`, `-e`, `-r`, python `-m`) or has none.
 */
function scriptOperand(argv: string[], scan?: { inline?: boolean }): string | undefined {
  const p = argv[0];
  if (!p) return undefined;
  if (p === 'source' || p === '.') return argv[1];
  const shell = SHELLS.test(p);
  if (!shell && !INTERPRETER.test(p)) return undefined;
  if (shell && shellCode(argv) !== undefined) {
    if (scan) scan.inline = true;
    return undefined;
  }
  const values = shell ? /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/ : /^python|^pypy/i.test(p) ? /^(?:-[WX]|--check-hash-based-pycs)$/ : /^(?:node|nodejs|bun|deno|tsx|ts-node(?:-\w+)?)$/i.test(p) ? /^(?:-r|--require|--import|--loader|--experimental-loader|-C|--conditions|--input-type|--env-file|--title)$/ : /^(?:-[IMmx]|-C)$/;
  const inline = shell ? /^-[A-Za-z]*s$/ : /^python|^pypy/i.test(p) ? /^-[A-Za-z]*[cm]$/ : /^(?:node|nodejs|bun|tsx|ts-node(?:-\w+)?)$/i.test(p) ? /^(?:-[pe]+|--eval|--print)$/ : /^(?:-[A-Za-z]*[eE]|-r)$/;
  for (let k = 1; k < argv.length; k++) {
    const a = argv[k]!;
    if (a === '--' || a === '-') return argv[k + 1] ?? (a === '-' ? '-' : undefined);
    if (!a.startsWith('-')) return a;
    if (inline.test(a)) {
      // (a shell's -s reads its program from stdin: not inline code)
      if (scan && !shell) scan.inline = true;
      return undefined;
    }
    if (values.test(a)) k++;
  }
  return undefined;
}

/**
 * T349 (contain round): the descriptor a path reads, however it is spelled (`/dev/fd//3`, `/dev//fd/3`, `/dev/./stdin`,
 * `/dev/fd/../fd/0`, `/proc/thread-self/fd/3`, `/proc/PID/task/TID/fd/3`): its number; `'?'` for another path under
 * /dev or /proc this check does not model; undefined for an ordinary file.
 */
export function descriptorOf(file: string): string | undefined {
  if (!/^\/+(?:dev|proc)(?:\/|$)/.test(file)) return undefined;
  const n = path.posix.normalize(file);
  if (n === '/dev/stdin') return '0';
  const m = /^\/dev\/fd\/0*(\d+)$/.exec(n) ?? /^\/proc\/(?:self|thread-self|\d+)\/(?:task\/\d+\/)?fd\/0*(\d+)$/.exec(n);
  if (m) return m[1] || '0';
  if (/^\/dev\/(?:null|zero|tty|urandom|random)$/.test(n)) return undefined;
  return '?';
}

/** A shell with no -c and no script operand, an interpreter given `-` or nothing, or `source /dev/stdin`: reads its program from stdin. */
function readsProgramFromStdin(argv: string[]): boolean {
  const p = argv[0];
  if (!p) return false;
  if (p === 'source' || p === '.') return argv[1] === '-' || descriptorOf(argv[1] ?? '') === '0';
  const shell = SHELLS.test(p);
  if (!shell && !INTERPRETER.test(p)) return false;
  const args = argv.slice(1);
  // T349 (contain round): the operand read by the program's own grammar (options with values before `-`: python3 -X dev
  // -, -W ignore, node --input-type …), any spelling of descriptor 0 included
  const scan: { inline?: boolean } = {};
  const operand = scriptOperand(argv, scan);
  if (scan.inline) return false;
  return operand === undefined || operand === '-' || (shell && args.includes('-s')) || descriptorOf(operand) === '0';
}

/** Round 5: environment variables whose value is a program some tool runs (set inline, exported, or via env). */
const CMD_ENV = /^(GIT_PAGER|GIT_SSH|GIT_SSH_COMMAND|GIT_EXTERNAL_DIFF|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_ASKPASS|SSH_ASKPASS|GIT_PROXY_COMMAND|GIT_CONFIG_(?:COUNT|PARAMETERS|KEY_\d+|VALUE_\d+|GLOBAL|SYSTEM)|PAGER|MANPAGER|EDITOR|VISUAL|LESSOPEN|LESSCLOSE|BROWSER|SYSTEMD_PAGER|BASH_ENV|ENV|PROMPT_COMMAND)=([\s\S]*)$/;

/** git config keys whose value is a command (or decides which program runs). */
const GIT_CMD_KEY = /^(?:(?:diff|merge)tool\.[^=]+\.cmd|core\.(?:pager|sshcommand|fsmonitor|editor|hookspath|askpass|gitproxy)|sequence\.editor|diff\.external|diff\.[^=]+\.(?:command|textconv)|filter\.[^=]+|merge\.[^=]+\.driver|credential\.(?:[^=]+\.)?helper|alias\.[^=]+|pager\.[^=]+|gpg\.(?:[^=]+\.)?program|gpg\.ssh\.defaultkeycommand|trailer\.[^=]+\.(?:command|cmd)|sendemail\.(?:sendmailcmd|smtpserver|tocmd|cccmd)|remote\.[^=]+\.(?:uploadpack|receivepack|vcs)|core\.(?:alternaterefscommand|gitproxy)|uploadpack\.packobjectshook|interactive\.difffilter|ssh\.variant|web\.browser|browser\.[^=]+\.(?:cmd|path)|man\.[^=]+\.(?:cmd|path)|include\.path|includeif\..+)$/i;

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
  // final review: the program gets arguments only known at run time (diff.external the diffed paths, an editor the
  // file, a credential helper its action, a filter's %f, a merge driver's %O %A %B …), except pagers (their input)
  else if (/^credential\./i.test(key)) {
    if (v.startsWith('!')) out.code.push(`${v.slice(1)} ${INPUT_WORD}`);
  } else if (/^(?:core\.pager|pager\.[^=]+|interactive\.difffilter|ssh\.variant)$/i.test(key)) out.code.push(v.replace(/^!/, ''));
  else out.code.push(/%[a-zA-Z]/.test(v) ? v.replace(/^!/, '').replace(/%[a-zA-Z]/g, INPUT_WORD) : `${v.replace(/^!/, '')} ${INPUT_WORD}`);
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
  // final review (T473): split --filter=CMD runs CMD per chunk through the shell; sqlite3 `.shell CMD` / `.system CMD`
  // run CMD: the literal command is checked as a command line (deny/ask rules, protected paths) besides being unknown
  else if (p === 'split') {
    const words = canonLongOptions('split', args).words;
    for (let k = 0; k < words.length; k++) {
      const m = /^--filter(?:=([\s\S]*))?$/.exec(words[k]!);
      if (!m) continue;
      const v = m[1] ?? words[k + 1];
      if (v === undefined) continue;
      if (!isStatic(v)) out.why ??= 'split --filter runs a command only known at run time';
      else out.code.push(v);
    }
  } else if (p === 'sqlite3') {
    // T541 (contain round): dot-commands by any prefix (`.she`, `.sys`, `.sh`), the pipe forms (`.once |CMD`,
    // `.output |CMD`, `.import "|CMD"`) and programs it starts: the command line is checked, and the line is unknown
    const fx = sqliteEffects(args);
    out.code.push(...fx.commands);
    if (fx.commands.length || fx.program) out.why ??= fx.program ?? 'sqlite3 runs a shell command (.shell / .system, a piped .output)';
  } else if (p === 'pandoc') {
    // T541 (contain round): --filter PROGRAM runs PROGRAM on the document (with the output format as its argument);
    // a Lua filter is code too
    const words = canonLongOptions('pandoc', args).words;
    for (let k = 0; k < words.length; k++) {
      const m = /^(?:--filter|-F)(?:=([\s\S]*))?$/.exec(words[k]!) ?? (/^-F./.test(words[k]!) ? [words[k]!, words[k]!.slice(2)] : null);
      if (m) {
        const v = m[1] ?? words[++k];
        if (v !== undefined && isStatic(v)) out.code.push(`${v} ${INPUT_WORD}`);
        out.why ??= 'pandoc --filter runs a program';
      } else if (/^--lua-filter(?:=|$)/.test(words[k]!)) out.why ??= 'pandoc --lua-filter runs Lua code';
    }
  }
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

const SPAWN_API = /\bos\.(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*)\b|(?<![\w.$])system\s*[(q"'\[]|\bpopen\s*\(|\bsubprocess\s*\.\s*\w+\s*\(|\bfrom\s+subprocess\s+import\b|\bcommands\.getoutput|\bpty\.spawn|\b__import__\s*\(|\bimportlib\s*\.\s*\w+\s*\(|\bprocess\.(?:binding|_linkedBinding|dlopen)\s*\(|(?<![\w.$])(?:system2|shell)\s*\(|(?<![\w.$])(?:eval|exec)\s*[(q"'\[]|(?<![\w.])compile\s*\(|\bchild_process\b|\bexec(?:Sync|File\w*|[lv]p?e?)?\s*\(|\bspawn(?:Sync)?\s*\(|\bshell_exec\b|\bpassthru\b|\bproc_open\b|\bpcntl_exec\b|\bIO\.popen\b|\bKernel\.(?:system|exec|spawn)\b|\bProcess\.spawn\b|\bOpen3\b|\bqx\b|%x[({\[<|]|`|\bopen\b[^;]*["']\s*\||\bopen\b[^;]*\|\s*["']|\bcreate_subprocess_(?:exec|shell)\b|\bopen\b[^;]*["']-?\|-?["']|\bos\.execute\b|\bio\.popen\b|\bDeno\.(?:run|Command)\b|\bBun\.(?:spawn\w*|\$)|\bdo shell script\b|\brequire\s*\(\s*["'](?:node:)?(?:child_process|worker_threads|vm)["']|\bvm\.run|\bnew\s+Function\b/;
/** awk also runs commands through `print | "cmd"`, `|&` and `"cmd" | getline` (final review: `c | getline`, `print | c`). */
const AWK_SPAWN = /\|\s*["']|\|&|["']\s*\|\s*getline|\|\s*getline\b|\bprint[f]?\b[^;{}\n]*\|/;

/**
 * T348 final review: process starts and calls by a computed name that SPAWN_API's names miss, matched on the code with
 * its string literals blanked (so a word inside a string does not count): a module imported under another name
 * (`import subprocess as s`, `from os import popen as p`), a spawn method on any receiver (`o.system(…)`), perl and
 * ruby calls without parentheses (`system $c`, `system c`, `exec @a`), reaching functions by name (getattr, globals,
 * `fs[name]`, a computed `require`, `send`, `&$f`, `call_user_func`, `_G[…]`), and evaluated code.
 */
const SPAWN_MASKED: Record<string, RegExp> = {
  python: /\bsys\s*\.\s*modules\b|__getattribute__|__getattr__|__subclasses__|__globals__|__reduce(?:_ex)?__|\b(?:pickle|cPickle|_pickle|dill|cloudpickle|marshal|jsonpickle|shelve)\s*\.\s*(?:loads?|Unpickler|open)\b|\bcProfile\b|\bprofile\s*\.\s*run|\btimeit\b|\brunpy\b|\bpdb\s*\.\s*run|\bcode\s*\.\s*(?:interact|Interactive\w*|compile_command)\b|\bdoctest\b|\bcreate_subprocess_(?:exec|shell)\b|\bfrom\s+(?:subprocess|pty|commands)\s+import\b|\bfrom\s+(?:os|posix|nt)\s+import\b[^;\n]*(?:\*|\b(?:system|popen|spawn\w*|exec\w*|fork\w*|posix_spawn\w*|startfile)\b)|\bimport\s+(?:posix|nt|ctypes|cffi|pty|commands)\b|(?<![\w.])(?:getattr|globals|locals|vars|methodcaller|attrgetter|eval|exec|compile|breakpoint)\s*\(|__dict__|__builtins__|\bimportlib\b|\b__import__\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|fork\w*)\b/,
  node: /\bchild_process\b|\.\s*(?:spawn\w*|fork|execSync|execFile\w*)\s*\(|\brequire\s*\(\s*[^'"`\s)]|\bimport\s*\(|\bfs(?:\.promises)?\s*\[|\bReflect\s*\.|\bglobalThis\s*\[|\bprocess\s*\.\s*(?:mainModule|binding|_linkedBinding|dlopen)\b|\bmodule\s*\.\s*constructor\b|\bnew\s+Function\b|\bFunction\s*\(|(?<![\w.$])eval\s*\(|\bvm\b|\bworker_threads\b|\bDeno\s*\.\s*(?:run|Command)\b|\bBun\s*\.\s*(?:spawn\w*|\$)/,
  perl: /\bPOSIX\s*::\s*(?:system|exec\w*|popen|fork)\b|(?<![\w$>:%@])(?:system|exec|qx|readpipe|fork)\b(?!\s*=>)|`|&\s*\{|&\s*\$|->\s*can\b|\*\s*\{|\bno\s+strict\b|\bdo\s+["'$]|\brequire\s+\$|(?<![\w$>:])eval\b/,
  ruby: /(?<![\w$.:@])(?:system|exec|spawn|fork|syscall|eval|instance_eval|class_eval|module_eval|binding)\b|`|%x|\bIO\s*\.\s*popen\b|\bOpen3\b|\bPTY\b|\bProcess\s*\.\s*(?:spawn|exec)\b|\bKernel\b|\.\s*(?:send|public_send|__send__|method|instance_variable_get)\s*[(:]|\bconst_get\b|\bopen\s*\(?\s*["']\|/,
  php: /\$\w+\s*\(|\bcall_user_func(?:_array)?\b|\$\{|(?<![\w$>])(?:eval|exec|system|passthru|shell_exec|proc_open|popen|pcntl_exec|assert|create_function)\s*\(|`/,
  lua: /\b(?:_G|_ENV)\s*\[|\bload(?:string|file)?\s*\(|\bdofile\b|\brequire\b|\bos\s*\.\s*execute\b|\bio\s*\.\s*popen\b/,
};

/**
 * T348 final review: python names bound to a module that starts processes (`import subprocess as s`, `import os as o`,
 * `s = subprocess`), and whether the code calls a process start through one (`s.run(…)`, `o.system(…)`); a module bound
 * to a name and passed on as a value (`f(subprocess)`, `x = o`) is unknown too.
 */
function pythonModuleAliasSpawns(masked: string): boolean {
  const kind = new Map<string, 'os' | 'sub'>([['os', 'os'], ['posix', 'os'], ['nt', 'os'], ['subprocess', 'sub']]);
  /** names that really hold one of those modules here (imported, or assigned from one) */
  const bound = new Set<string>();
  for (const m of masked.matchAll(/\bimport\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*)/g)) {
    for (const part of m[1]!.split(',')) {
      const mm = /^\s*([\w.]+)\s+as\s+(\w+)\s*$/.exec(part);
      if (mm && kind.has(mm[1]!)) {
        kind.set(mm[2]!, kind.get(mm[1]!)!);
        bound.add(mm[2]!);
      } else if (kind.has(part.trim())) bound.add(part.trim());
    }
  }
  for (let guard = 0; guard < 4; guard++)
    for (const m of masked.matchAll(/(?<![\w.])(\w+)\s*=\s*(\w+)\s*(?=$|[;\n)])/g))
      if (kind.has(m[2]!) && !kind.has(m[1]!)) {
        kind.set(m[1]!, kind.get(m[2]!)!);
        if (bound.has(m[2]!)) bound.add(m[1]!);
      }
  // T544 (contain round): data flow the alias reading does not follow is unknown: the module used as a value anywhere
  // outside an import (`[os][0]`, `f(os)`, `a, b = os, 1`, `lambda m: …)(os)`), and a process-start function taken
  // without calling it (`P = subprocess.Popen`, `s = os.system`)
  const noImports = masked.replace(/\bfrom\s+[\w.]+\s+import\b[^;\n]*|\bimport\b[^;\n]*/g, '');
  for (const [name, k] of kind) {
    const n = name.replace(/[.]/g, '\\.');
    if (k === 'sub' && new RegExp(`(?<![\\w.])${n}\\s*\\.\\s*\\w+\\s*\\(`).test(masked)) return true;
    if (k === 'os' && new RegExp(`(?<![\\w.])${n}\\s*\\.\\s*(?:system|popen|spawn\\w*|posix_spawn\\w*|fork\\w*|startfile|exec\\w*)\\s*\\(`).test(masked)) return true;
    // the module itself handed on as a value (`run_with(subprocess)`, `[os]`, `y = [os][0]`)
    if (!bound.has(name)) continue;
    if (new RegExp(`(?<![\\w.])${n}\\b(?!\\s*\\.)`).test(noImports)) return true;
    if (k === 'sub' && new RegExp(`(?<![\\w.])${n}\\s*\\.\\s*(?!__\\w+__|PIPE\\b|STDOUT\\b|DEVNULL\\b|CalledProcessError\\b|TimeoutExpired\\b|CompletedProcess\\b|SubprocessError\\b)\\w+\\b(?!\\s*[(.\\w])`).test(noImports)) return true;
    if (k === 'os' && new RegExp(`(?<![\\w.])${n}\\s*\\.\\s*(?:system|popen|spawn\\w*|posix_spawn\\w*|fork\\w*|startfile|exec\\w*)\\b(?!\\s*\\()`).test(noImports)) return true;
  }
  return false;
}

/**
 * T544 (contain round): SPAWN_API on the code as written, except a match that starts inside a string literal holding
 * only words (`print('exec')`, `{'exec': 1}`, `console.log('child_process')`, `puts "system"`): that string is data,
 * not a call. A literal with anything else in it (code handed to something) still counts.
 */
function spawnApiHit(code: string): boolean {
  const re = new RegExp(SPAWN_API.source, 'g');
  let spans: [number, number][] | undefined;
  for (const m of code.matchAll(re)) {
    spans ??= stringSpans(code);
    const at = m.index!;
    const s = spans.find(([a, b]) => at >= a && at < b);
    if (!s || !/^[\w\s.,:!?-]*$/.test(code.slice(s[0], s[1]))) return true;
  }
  return false;
}

/** The [start, end) of each string literal's contents (as maskStrings reads them). */
function stringSpans(code: string): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c !== '"' && c !== "'") continue;
    const q = code.startsWith(c.repeat(3), i) ? c.repeat(3) : c;
    const start = i + q.length;
    let j = start;
    for (; j < code.length && !code.startsWith(q, j); j++) if (code[j] === '\\') j++;
    out.push([start, Math.min(j, code.length)]);
    i = j + q.length - 1;
  }
  return out;
}

/** The code with the contents of its string literals blanked (quotes kept; `'''`/`"""` too), for matching names in it. */
export function maskStrings(code: string): string {
  let out = '';
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c !== '"' && c !== "'") {
      out += c;
      continue;
    }
    const triple = code.startsWith(c.repeat(3), i);
    const q = triple ? c.repeat(3) : c;
    out += q;
    i += q.length;
    for (; i < code.length && !code.startsWith(q, i); i++) {
      if (code[i] === '\\') {
        out += '  ';
        i++;
        continue;
      }
      out += code[i] === '\n' ? '\n' : ' ';
    }
    if (i < code.length) out += q;
    i += q.length - 1;
  }
  return out;
}

/**
 * Inline interpreter code (`python -c`, `node -e`, `perl -e`, an awk program …) that starts processes, evaluates
 * strings or imports modules dynamically: undefined when it does none of that; otherwise its string literals (round 5:
 * the line is unknown in any case, list-form arguments `['rm','-rf','x']` and `__import__` included; the strings are
 * analysed too so a protected path or a deny rule they name still decides).
 */
function spawnedStrings(argv: string[], stdinCode?: string): string[] | undefined {
  const p = argv[0];
  if (!p) return undefined;
  const codes: string[] = stdinCode !== undefined ? [stdinCode] : [];
  if (/^(?:g|m|n)?awk$/.test(p)) {
    if (argv.includes('-f')) return undefined;
    const prog = argv.slice(1).find((a, k, rest) => !a.startsWith('-') && !['-F', '-v'].includes(rest[k - 1] ?? ''));
    if (prog !== undefined) codes.push(prog);
  } else if (INTERPRETER.test(p) && stdinCode === undefined) {
    // final review (T348): every code option of the line (perl -e … -e …), node's -pe (split as `-p e CODE`)
    for (let k = 1; k < argv.length; k++) {
      if (argv[k] === '--') break;
      if (!/^(?:-[A-Za-z]*[ceE]|-r|--eval|--print|-p|-Command|-command|-script)$/.test(argv[k]!)) continue;
      const v = /^(?:node|nodejs|bun|tsx|ts-node(?:-\w+)?)$/.test(p) && /^[pe]$/.test(argv[k + 1] ?? '') ? argv[k + 2] : argv[k + 1];
      if (v !== undefined) codes.push(v);
    }
    if ((p === 'deno' || p === 'bun') && argv[1] === 'eval' && argv[2] !== undefined) codes.push(argv[2]);
    // T335 final review: the attached forms (`--eval=CODE`, `--print=CODE`, python `-cCODE`, perl/ruby `-eCODE`)
    for (const a of argv.slice(1)) {
      const m = a.match(/^--(?:eval|print)=([\s\S]+)$/) ?? (/^(?:python|pypy)/i.test(p) ? a.match(/^-[bBdEhiIOPqRsSuvVx]*c([\s\S]+)$/) : /^(?:perl|ruby)$/i.test(p) ? a.match(/^-[a-df-zA-DF-Z]*[eE]([\s\S]+)$/) : null);
      if (m) codes.push(m[1]!);
    }
  }
  const lang = /^(?:python\d*(?:\.\d+)?|pypy\d*)$/i.test(p) ? 'python' : /^(?:node|nodejs|deno|bun|tsx|ts-node(?:-\w+)?)$/i.test(p) ? 'node' : /^(?:perl|ruby|php|lua)$/i.test(p) ? p.toLowerCase() : /^luajit$/i.test(p) ? 'lua' : undefined;
  const code = codes.join('\n');
  // (contain round: php names a process start in a string handed to a callable, `array_map("system", …)`)
  if (!codes.length || !(spawnApiHit(code) || (lang === 'php' && /["'](?:system|exec|passthru|shell_exec|popen|proc_open|pcntl_exec|assert|eval)["']/.test(code)) ||(/awk$/.test(p) && AWK_SPAWN.test(code)) || (lang && SPAWN_MASKED[lang]!.test(maskStrings(code))) || (lang === 'python' && pythonModuleAliasSpawns(maskStrings(code))))) return undefined;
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
  // T472 final review: with extglob on (`shopt -s extglob`, `bash -O extglob`) `@(a|b)`, `!(x)`, `*(…)`, `+(…)`, `?(…)`
  // are patterns, and bash reads the line differently from this lexer (it splits them at `(` and `|`): unknown
  const extglob = /\bextglob\b/.test(command) && /(?<![$<>\w\\])[?*+@!]\((?!\()/.test(command);
  const kept: string[] = [];
  const resolved: string[] = [];
  const dynamic: string[] = [];
  if (extglob) dynamic.push('an extglob pattern, which bash reads differently once extglob is on');
  // T543 (contain round): shell state whose value is code. A prompt string (PS4 under `set -x`, PS0-PS2 in an
  // interactive shell) is expanded, command substitutions included; an arithmetic context (`$((v))`, `[[ $v -eq 0 ]]`,
  // `declare -i`, `let`, `((…))`) evaluates a variable's value as an expression, so a value holding an array subscript
  // with `$(…)` runs it; an exported `BASH_FUNC_name%%` is a function definition every child bash imports
  if (/\bPS[0124]=\S*(?:\$\(|`|\$\{)/.test(command)) dynamic.push('a prompt string (PS4 …) that bash expands, command substitutions included');
  if (/[A-Za-z_]\w*\[[^\]]*(?:\$\((?!\()|`)/.test(command) && /\$\(\(|\(\(|\blet\s|\b(?:declare|typeset|local|export|readonly)\s+(?:-\w+\s+)*-\w*i|\[\[[^\]]*\s-(?:eq|ne|lt|le|gt|ge)\s|\$\{\w+:/.test(command)) dynamic.push('an arithmetic evaluation of a value whose array subscript runs a command');
  if (/BASH_FUNC_/.test(command)) dynamic.push('an exported BASH_FUNC_ function, which every child bash imports as code');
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
  /** T362 final review: IFS was assigned on the line: how bash splits an unquoted expansion is unknown from then on. */
  let ifsChanged = false;
  /**
   * T477 final review: one assignment word `NAME=V` / `NAME+=V` / `NAME[i]=V` of this shell. A quoted `$` in the value
   * (T443), an array element, `+=` to a variable without a known value, or an assignment that may not run (or may run
   * more than once) leaves NAME unknown; `$(mktemp …)` with literal options is a file in the temp directory.
   */
  const assignVar = (w: string, quotedDollar: boolean, mayNotRun: boolean) => {
    const m = /^([A-Za-z_]\w*)(\[[^\]]*\])?(\+?)=([\s\S]*)$/.exec(w);
    if (!m) return;
    const [, name, index, plus, value] = m as unknown as [string, string, string | undefined, string, string];
    if (name === 'IFS') ifsChanged = true;
    if (index !== undefined || mayNotRun || (quotedDollar && /[$`]/.test(value))) return void vars.delete(name);
    const temp = mktempValue(value, command);
    const v = temp ?? value;
    if (plus) {
      const old = vars.get(name);
      if (old === undefined || name === 'IFS') vars.delete(name);
      else vars.set(name, old + v);
    } else vars.set(name, v);
  };
  /**
   * T477 final review: what a command does to the line's variables: declare/typeset/local/export/readonly assign
   * (options other than -x/-r/-g make the value something else: unknown; a nameref `-n` makes every later assignment
   * unknown), unset/read/mapfile/readarray/printf -v/getopts/for/select/let set names to values only known at run time,
   * and code run in this shell (eval, source, a called function, a trap) may set any variable.
   */
  let namerefs = false;
  const forgetVars = (prog: string, real: string[], mayNotRun: boolean, runsHere: boolean) => {
    const args = real.slice(1);
    if (runsHere) {
      vars.clear();
      if (args.some((a) => /(?<![\w${])IFS\b/.test(a))) ifsChanged = true;
      return;
    }
    if (/^(?:declare|typeset|local|export|readonly)$/.test(prog)) {
      const opts = args.filter((a) => /^[-+][A-Za-z]+$/.test(a)).join('');
      if (/n/.test(opts)) namerefs = true;
      const plain = !/[^-+xrg]/.test(opts.replace(/^[-+]/, '').replace(/[-+]/g, ''));
      for (const a of args) if (ASSIGN.test(a)) assignVar(a, false, mayNotRun || !plain || prog === 'local');
      if (prog === 'local' || !plain) for (const a of args) if (/^[A-Za-z_]\w*$/.test(a)) vars.delete(a);
    } else if (/^(?:unset|read|mapfile|readarray|getopts|for|select|let)$/.test(prog) || (prog === 'printf' && args.includes('-v'))) {
      for (const a of args) {
        for (const m of a.matchAll(/(?<![\w$])([A-Za-z_]\w*)/g)) {
          vars.delete(m[1]!);
          if (m[1] === 'IFS') ifsChanged = true;
        }
      }
      if (prog === 'read') vars.delete('REPLY');
      if (prog === 'mapfile' || prog === 'readarray') vars.delete('MAPFILE');
    }
    if (namerefs) vars.clear();
  };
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
    /** T349 final review: what each input descriptor of this command reads: code (a here-string or here-document) or a file. */
    const fdIn = new Map<string, { code?: string; file?: string }>();
    const literalDollar = new Set<number>();
    const literalWords: string[] = [];
    const quotedGlobs: string[] = [];
    // T477 final review: expansions that assign (`${X:=v}`, `${X=v}`, `$((X=1))`, `$((X++))`) leave X unknown after
    // this command; T362: a word naming IFS (`IFS=x cmd`, `export IFS=…`) changes how later expansions split
    const assignedByWords: string[] = [];
    let ifsWord = false;
    for (const tk of cmd) {
      if (tk.k !== 'word') continue;
      for (const m of tk.v.matchAll(/\$\{([A-Za-z_]\w*):?=/g)) assignedByWords.push(m[1]!);
      for (const m of tk.v.matchAll(/\$\(\(([^]*?)\)\)/g)) for (const n of m[1]!.matchAll(/([A-Za-z_]\w*)\s*(?:[-+*/%&|^]|<<|>>)?=(?!=)|([A-Za-z_]\w*)\s*(?:\+\+|--)|(?:\+\+|--)\s*([A-Za-z_]\w*)/g)) assignedByWords.push((n[1] ?? n[2] ?? n[3])!);
      if (/(?<![\w${])IFS\b/.test(tk.v) && !/^\$/.test(tk.v)) ifsWord = true;
    }
    for (let k = 0; k < cmd.length; k++) {
      const tk = cmd[k]!;
      if (tk.k === 'redir') {
        if (tk.body !== undefined) heredocs.push(tk.body);
        // T190: a body with no delimiter line may be a `<<` we misread (a shift the lexer did not recognise): its lines
        // are analysed as commands too, so they can only add hits
        if (tk.unterminated && tk.body) nested.push(tk.body);
        const next = cmd[k + 1];
        // (final review: a known line variable in the target is substituted, as bash does; a target that would split is an
        // "ambiguous redirect" and writes nothing, so the joined value is enough)
        const tgt = next && next.k === 'word' ? (next.lit || (ifsChanged && !next.dq && /\$/.test(next.v)) ? next.v : expand(next.v)) : '';
        if (next && next.k === 'word' && next.qd && /[$`]/.test(next.v)) literalWords.push(next.v);
        if (next && next.k === 'word') {
          k++;
          if (next.subs) wordSubs.push(...next.subs);
        }
        rawRedirs.push({ op: tk.v, target: tgt });
        const fdm = /^(\d*)(<<<|<<-?|<)$/.exec(tk.v);
        if (fdm) fdIn.set(fdm[1] || '0', fdm[2] === '<<<' ? { code: tgt } : fdm[2] !== '<' ? { code: tk.body ?? '' } : { file: tgt });
        redirs.push(/&$/.test(tk.v) && /^(?:\d+|-)$/.test(tgt) ? tk.v + tgt : `${tk.v} ${quoteWord(tgt)}`);
      } else if (tk.k === 'word') {
        if (tk.subs) wordSubs.push(...tk.subs);
        // expansion of a known variable is split into words, as the shell does for unquoted ones
        const e = tk.lit ? tk.v : expand(tk.v);
        if (tk.qd) literalDollar.add(words.length);
        if (tk.qd && /[$`]/.test(tk.v)) literalWords.push(tk.v);
        if (tk.qg) quotedGlobs.push(tk.v);
        // T362 final review: after an IFS assignment an unquoted expansion splits at characters this check does not
        // follow (`IFS=x; rm -rf $T` with T=testsxsrc removes tests and src): the word is only known at run time
        // (with the line's IFS known and every variable of the word known, the words of that split are targets too,
        // so a protected one is still refused: `rm -rf tests src`)
        if (ifsChanged && !tk.lit && !tk.dq && /\$/.test(tk.v)) {
          const ifs = vars.get('IFS');
          if (ifs !== undefined && ifs !== '' && !/[$`]/.test(e)) words.push(...e.split(new RegExp(`[${ifs.replace(/[\\\]^-]/g, '\\$&')}]+`)).filter(Boolean));
          // T362 (contain round): the marker goes after an option or `key=` prefix (`dd of=$X`, `sort -o$X`,
          // `--output=$X`, `cp -t$X`), so the option keeps its name and its value is the computed (unknown) target; in
          // front of the word it hid the option and the write with it
          const pre = /^(?:-[^$`=\s]*=?|[A-Za-z_][\w.-]*=)/.exec(tk.v)?.[0] ?? '';
          words.push(`${tk.v.slice(0, pre.length)}${IFS_SPLIT}${tk.v.slice(pre.length)}`);
          continue;
        }
        // T362 round 3: not a variable used in double quotes (`sh -c "$C"`): its value is one word
        words.push(...(e !== tk.v && /\s/.test(e) && !tk.dq ? e.split(/\s+/).filter(Boolean) : [e]));
      }
    }
    // T477 final review: the assignments of this command, also after a compound keyword (`then T=x`, `do T=x`,
    // `{ T=x; }`), with `+=`; one that may not run, or may run more than once (after && or ||, inside if/case/loop
    // bodies, a function body, a pipeline element or a background list) leaves the variable unknown
    const mayNotRun = () => prevSep === '&&' || prevSep === '||' || condDepth > 0 || !!fnOpen || !!fnHeader || prevSep === '|' || prevSep === '|&' || sep === '|' || sep === '|&' || sep === '&';
    let lead = 0;
    while (lead < words.length && /^(?:then|do|else|elif|if|while|until|!|\{|time)$/.test(words[lead]!)) lead++;
    if (words.length > lead && words.slice(lead).every((w) => ASSIGN.test(w))) {
      // (T477 contain round: `T=(…)` lexes as `T=` before a `(`: an array assignment, whose value this check does not keep)
      for (let k = lead; k < words.length; k++) assignVar(words[k]!, literalDollar.has(k), mayNotRun() || (k === words.length - 1 && sep === '(' && /=$/.test(words[k]!)));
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
        }
        // final review: the program a command-valued variable names gets arguments only known at run time appended
        // (GIT_EXTERNAL_DIFF gets the diffed paths, an EDITOR the file, GIT_SSH_COMMAND the host and command, LESSOPEN
        // the file for %s): its value is analysed with such a word, so `GIT_EXTERNAL_DIFF='rm -f' git diff tests/x`
        // is an rm of targets only known at run time, not an rm of nothing
        else if (name === 'BROWSER') nested.push(...value.split(':').filter(Boolean).map((v) => `${v} ${INPUT_WORD}`));
        else if (/^LESS(?:OPEN|CLOSE)$/.test(name!)) nested.push(value.replace(/^\|+-?/, '').replace(/%s/g, INPUT_WORD));
        else if (value.trim()) nested.push(/^(?:GIT_PAGER|PAGER|MANPAGER|SYSTEMD_PAGER|PROMPT_COMMAND)$/.test(name!) ? value : `${value} ${INPUT_WORD}`);
      }
      const head = words.slice(0, at).map((w, k) => (progAt.has(k) ? progName(w) : w));
      const real = words[at] !== undefined ? [prog, ...expandFlags(prog, words.slice(at + 1))] : [];
      const code = shellCode(real);
      if (code !== undefined) nested.push(code);
      // T570 (contain campaign, seed 9202): `sh` may be dash, where `T+=x` is not an assignment but a command (T keeps
      // its value): its code is also analysed in that reading (`sh -c 'T=tests; T+=_old; rm -rf "$T"'` removes tests)
      if (code !== undefined && /^(?:sh|dash|ash|posh|ksh|mksh)$/.test(prog) && /(?:^|[\s;&|(){}])[A-Za-z_]\w*\+=/.test(code)) nested.push(code.replace(/(^|[\s;&|(){}])[A-Za-z_]\w*\+=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s;&|()]*)/g, '$1:'));
      // T440: eval runs its code in this shell
      const here: string[] = [];
      let callBody: string | undefined;
      if (code !== undefined && prog === 'eval') here.push(code);
      // T349 final review: a script read from a process substitution (`bash <(…)`, `python3 <(…)`) runs whatever that
      // command prints: unknown; one read from another descriptor (`bash /dev/fd/3 3<<< CODE`, `source /dev/fd/3
      // 3<<EOF`) runs the code that descriptor is given: analysed, or unknown when it is not on the line
      const script = scriptOperand(real);
      const fdCode: string[] = [];
      if (script !== undefined) {
        // T349 (contain round): any spelling of a descriptor path (descriptorOf); another /dev or /proc path is unknown
        const fd = descriptorOf(script);
        if (/^[<>]\(/.test(script) && prog !== 'source' && prog !== '.') dynamic.push(`${prog} runs the output of a command as its program`);
        else if (fd === '?') dynamic.push(`${prog} reads its program from ${script}, a device path this check does not model`);
        else if (fd !== undefined && fd !== '0') {
          const src = fdIn.get(fd);
          if (src?.code !== undefined) fdCode.push(src.code);
          else dynamic.push(`${prog} reads its program from descriptor ${fd}${src?.file ? ` (the file ${src.file})` : ''}`);
        }
      }
      // T349 (contain round): awk reading its program from its input or a descriptor (`awk -f -`, `-f /dev/stdin`,
      // `-f /dev/fd/3`) runs code this check does not read: unknown
      if (/^(?:g|m|n)?awk$/.test(prog)) {
        for (let k = 1; k < real.length; k++) {
          const f = real[k] === '-f' || real[k] === '--file' ? real[k + 1] : /^--file=/.test(real[k]!) ? real[k]!.slice(7) : /^-f./.test(real[k]!) ? real[k]!.slice(2) : undefined;
          if (f !== undefined && (f === '-' || descriptorOf(f) !== undefined || /^[<>]\(/.test(f))) dynamic.push(`${prog} reads its program from ${f}`);
        }
      }
      const why = dynamicInput(real, rawRedirs, prevSep, code);
      if (why) dynamic.push(why);
      // round 5: a here-string fed to a shell (or to `source /dev/stdin`) is its code: analysed
      // (T349 contain round: `0<<<` is the same here-string on descriptor 0)
      const hereString = rawRedirs.find((r) => r.op === '<<<' || r.op === '0<<<');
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
      for (const fc of fdCode) {
        if (interp) stdinCode = stdinCode === undefined ? fc : `${stdinCode}\n${fc}`;
        else {
          nested.push(fc);
          if (prog === 'source' || prog === '.') here.push(fc);
        }
      }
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
      // T340/T543 (contain round): git options and subcommands that run a program or a command line (--upload-pack,
      // --receive-pack, --exec, clone/ls-remote -u, rebase -x, difftool -x, grep -O, bisect run, submodule foreach,
      // filter-branch filters): the program replacing git's own is unknown; a command line is analysed (with the
      // arguments git appends; where it runs somewhere else, each submodule or a temporary tree, its relative targets are
      // unknown: shellWrites.ts)
      if (prog === 'git') {
        const gp = gitProgramOptions(['git', ...words.slice(at + 1)]);
        if (gp.hit) dynamic.push(gp.hit);
        nested.push(...gp.nested);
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
      // final review (T348): GNU sed's `e COMMAND` runs COMMAND: checked as a command line (rules, protected paths)
      // T540 (contain round): a command only known at run time (`s/…/…/e` runs the pattern space, a script read with -f,
      // a script this check cannot read) is an unknown program, so deny and ask rules match it like `$C x`
      if (prog === 'sed' || prog === 'gsed') {
        const sx = sedEffects(canonLongOptions('sed', real.slice(1)).words);
        nested.push(...(sx.commands ?? []));
        if (sx.exec && !sx.commands?.length) dynamic.push(`sed: ${sx.exec}`);
      }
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
      // T471 final review: `history -w` / `-a` without a file write $HISTFILE (the line's value, else only known at run time)
      if (prog === 'history' || prog === 'bash' || prog === 'rbash') self.histfile = envHere.get('HISTFILE') ?? expand('$HISTFILE');
      pendingOps = [];
      commands.push(self);
      // T477 final review: commands that set (or may set) variables of this shell
      forgetVars(prog, real, mayNotRun(), !!(here.length || callBody !== undefined || prog === 'source' || prog === '.' || prog === 'trap' || prog === 'eval'));
      // T477 (contain round): an array assignment after a declaration builtin (`declare -a T=(…)`, `local T=(…)`) and a
      // braced assignment word (`export T{,}=x` is `export T=x T=x` after brace expansion; `{A,B}=x`) leave the
      // variable unknown (a braced name may be any of the line's variables)
      if (/^(?:declare|typeset|local|export|readonly)$/.test(prog)) {
        const arr = sep === '(' ? /^([A-Za-z_]\w*)\+?=$/.exec(real[real.length - 1] ?? '') : null;
        if (arr) vars.delete(arr[1]!);
        if (real.slice(1).some((a) => /^[\w{},]*\{[^=]*\}[\w{},]*\+?=/.test(a))) vars.clear();
      }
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
    for (const n of assignedByWords) {
      vars.delete(n);
      if (n === 'IFS') ifsChanged = true;
    }
    if (ifsWord) ifsChanged = true;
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
export function scopeActions(n: Pick<Normalized, 'commands' | 'trailing'>, command = '', lastpipeOn = false): { kind: ScopeKind; to: number }[][] {
  const cs = n.commands;
  // (final review, T440: also when the line that runs this code enables it, `bash -O lastpipe -c CODE`)
  const lastpipe = lastpipeOn || /\blastpipe\b/.test(command);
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
