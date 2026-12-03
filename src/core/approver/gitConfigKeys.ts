/**
 * T338 round 2 (review/verified/v18-security.json): git configuration that makes git run a program later, by
 * construction instead of a key list matched by a regex over the text.
 *
 *  1. git's global options are tokenised per git's own grammar (git.c handle_options): `-C <path>` and `-c <k>=<v>`
 *     take the next word; `--git-dir`, `--work-tree`, `--namespace`, `--super-prefix`, `--config-env`,
 *     `--attr-source` take the next word or `=value`; `--exec-path[=…]`, `--list-cmds=…` only attached; the rest
 *     (`-p`, `-P`, `--no-pager`, `--bare`, `--*-pathspecs`, `--no-optional-locks`, `--no-advice`, …) take none. The word
 *     after them is the subcommand. An option git does not know makes every later `config` word a candidate (fail
 *     closed: an unknown form is judged at least as strictly as the worst reading).
 *  2. `git config` is parsed for writes: the 2.46+ subcommands (`set`, `rename-section`, …), the legacy flags (`--add`,
 *     `--replace-all`, `--get*`, `--unset*`, `--list`, …) and their value options (`-f/--file`, `--blob`, `--type`,
 *     `--default`, `--comment`, `--value`, `--url`).
 *  3. Each written key (and each `-c` / `--config-env` key) is judged by gitProgramKey: patterns over git's
 *     documentation, not a list of spellings.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseGitArgs } from './optionGrammar.js';

/** Global options of git that take a value, as the next word or attached with `=`. */
const VALUE_OPTS = new Set(['--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--attr-source']);
/** Global options that take no value. */
const FLAG_OPTS = new Set(['-p', '--paginate', '-P', '--no-pager', '--no-replace-objects', '--bare', '--literal-pathspecs', '--no-literal-pathspecs', '--glob-pathspecs', '--noglob-pathspecs', '--icase-pathspecs', '--no-optional-locks', '--no-advice', '--no-lazy-fetch', '--html-path', '--man-path', '--info-path', '--exec-path', '-v', '--version', '-h', '--help']);

export interface GitGlobal {
  /** Indices (in the argv given, argv[0] = 'git') of the words that may be the subcommand. */
  subs: number[];
  /** `-c` values (`key=value`) and `--config-env` values (`key=ENVVAR`, marked env). */
  settings: { key: string; value: string; env: boolean }[];
}

/** git's global options and the subcommand position(s), see the module comment. */
export function parseGitGlobal(argv: string[]): GitGlobal {
  const out: GitGlobal = { subs: [], settings: [] };
  let unknownAt = -1;
  let i = 1;
  const setting = (s: string, env: boolean) => {
    const eq = s.indexOf('=');
    out.settings.push({ key: eq < 0 ? s : s.slice(0, eq), value: eq < 0 ? '' : s.slice(eq + 1), env });
  };
  while (i < argv.length) {
    const a = argv[i]!;
    if (!a.startsWith('-') || a === '-') break;
    if (a === '--') {
      i++;
      break;
    }
    if (a === '-c' || a === '-C') {
      if (a === '-c' && argv[i + 1] !== undefined) setting(argv[i + 1]!, false);
      i += 2;
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    if (VALUE_OPTS.has(name)) {
      const v = eq < 0 ? argv[i + 1] : a.slice(eq + 1);
      if (name === '--config-env' && v !== undefined) setting(v, true);
      i += eq < 0 ? 2 : 1;
      continue;
    }
    if (FLAG_OPTS.has(name) || (eq >= 0 && (name === '--exec-path' || name === '--list-cmds'))) {
      i++;
      continue;
    }
    // not one of git's: git refuses it, but read every later word as a possible subcommand rather than trust that
    if (unknownAt < 0) unknownAt = i;
    i++;
  }
  out.subs.push(i);
  if (unknownAt >= 0) for (let k = unknownAt + 1; k < argv.length; k++) if (k !== i) out.subs.push(k);
  return out;
}

/** Value options of `git config` (next word or `=value`). */
const CONFIG_VALUE_OPTS = new Set(['-f', '--file', '--blob', '--type', '--default', '--comment', '--value', '--url']);
/** `git config` modes that write nothing. */
const CONFIG_READ = /^(?:--get|--get-all|--get-regexp|--get-urlmatch|--get-color|--get-colorbool|-l|--list|--unset|--unset-all|--remove-section|-e|--edit)$/;
const CONFIG_FLAG = /^(?:--global|--system|--local|--worktree|--add|--replace-all|--all|--append|--regexp|--fixed-value|--bool|--int|--bool-or-int|--bool-or-str|--path|--expiry-date|--null|-z|--name-only|--show-origin|--show-scope|--includes|--no-includes|--no-type)$/;

/** Writes `git config ARGS` makes: [key, value] pairs and `rename` for a section rename; with an option git config does not know, every key-shaped word is a candidate key. */
export function gitConfigWrites(args: string[]): { writes: [string, string][]; rename: boolean } {
  // T338 round 4: git config's options by parse-options' grammar (`--fil F`, `--glob`, `--replace`, `-zf F` …)
  const p = parseGitArgs('config', args)!;
  const pos = p.operands;
  let read = false;
  let rename = false;
  let unknown = p.problems.length > 0;
  for (const o of p.options) {
    const name = `--${o.id}`;
    if (o.negated || CONFIG_VALUE_OPTS.has(name)) continue;
    if (name === '--rename-section') rename = true;
    else if (CONFIG_READ.test(name)) read = true;
    else if (!CONFIG_FLAG.test(name)) unknown = true;
  }
  const writes: [string, string][] = [];
  if (rename) return { writes, rename };
  const SUBS = /^(?:set|get|list|unset|rename-section|remove-section|edit)$/;
  if (pos[0] !== undefined && SUBS.test(pos[0]) && !/\./.test(pos[0])) {
    if (pos[0] === 'rename-section') return { writes, rename: true };
    if (pos[0] === 'set' && pos[1] !== undefined) writes.push([pos[1], pos.slice(2).join(' ')]);
    if (!unknown) return { writes, rename };
  } else if (!read && pos.length >= 2) writes.push([pos[0]!, pos[1]!]);
  // an option we do not know: any key-shaped word may be the key, the word after it the value
  if (unknown) for (let k = 0; k < pos.length; k++) if (/^[A-Za-z][\w-]*\..+/.test(pos[k]!)) writes.push([pos[k]!, pos[k + 1] ?? '']);
  return { writes, rename };
}

/** Names (the last dot-part of a key) whose value git runs as a program, uses as one, or loads as code/config. */
const PROGRAM_NAME = /(?:command|cmd|program|prog|helper|driver|editor|pager|askpass|gitproxy|hook|hookspath|tunnel|textconv|external|difffilter|uploadpack|receivepack|smtpserver|httpd|templatedir|fsmonitor|clean|smudge|process|vcs|viewer|browser)$/;
/** Of those, the names that also take a boolean, which names no program (`color.pager false`, `core.fsmonitor true`). */
const BOOLEAN_NAME = /^(?:pager|fsmonitor)$/;
const BOOLEAN = /^(?:true|false|yes|no|on|off|0|1)$/i;
/** Sections every key of which runs or loads something: aliases, per-command pagers, includes, config hooks, filters. */
const PROGRAM_SECTION = new Set(['alias', 'pager', 'include', 'includeif', 'hook', 'filter']);

/**
 * Why setting `key` (to `value`, when known) makes git run a program later, or null. By pattern over git-config(1):
 *  - a value starting with `!` (aliases, `submodule.<n>.update`) runs a shell command; an `ext::` value runs one;
 *  - every key of alias.*, pager.*, include.*, includeIf.*, hook.*, filter.*;
 *  - any key whose name ends in command/cmd/program/prog/helper/driver/editor/pager/askPass/gitProxy/hook/hooksPath/
 *    tunnel/textconv/external/diffFilter/uploadPack/receivePack/smtpServer/httpd/templateDir/fsmonitor/clean/smudge/
 *    process/vcs/viewer/browser (core.sshCommand, core.alternateRefsCommand, gpg.ssh.defaultKeyCommand, trailer.<t>.cmd,
 *    sendemail.smtpServer, imap.tunnel, instaweb.httpd …), except a boolean for pager/fsmonitor (`color.pager false`,
 *    `core.fsmonitor true`: the built-in, no program; a driver `true` IS the program `true`);
 *  - `<section>.<tool>.path`, the program of a named tool (difftool/mergetool/browser/man.<t>.path,
 *    lfs.customtransfer.<t>.path …), except `submodule.<n>.path` (a directory); two-part names ending in "path"
 *    (core.quotePath) are not programs, core.hooksPath is;
 *  - protocol.allow / protocol.<p>.allow other than `never` (enables `ext::` transports).
 * `category` tells the caller which floor category: safe.* weakens git's ownership check; remote/url rewrites retarget.
 */
export function gitProgramKey(key: string, value?: string): { why: string; category: 'persistence' | 'security-weakening' | 'publishing' } | null {
  const k = key.toLowerCase();
  const dot = k.indexOf('.');
  const last = k.lastIndexOf('.');
  if (dot <= 0 || last === k.length - 1) return null;
  const section = k.slice(0, dot);
  const name = k.slice(last + 1);
  const v = value?.trim();
  if (v && v.startsWith('!')) return { why: `${key} runs a shell command (!)`, category: 'persistence' };
  if (v && /^ext::/i.test(v)) return { why: `${key} is an ext:: URL (runs a command)`, category: 'persistence' };
  if (section === 'safe') return { why: `${key} weakens git's repository ownership checks`, category: 'security-weakening' };
  if ((section === 'remote' && (name === 'url' || name === 'pushurl')) || (section === 'url' && /insteadof$/.test(name))) return v === undefined || v === '' ? null : { why: `${key} retargets a git remote`, category: 'publishing' };
  if (section === 'protocol' && name === 'allow') return v && /^never$/i.test(v) ? null : { why: `${key} enables more git transports (ext:: runs commands)`, category: 'persistence' };
  if (PROGRAM_SECTION.has(section)) {
    if (section === 'pager' && v !== undefined && BOOLEAN.test(v)) return null;
    return { why: `${key} runs or loads something later`, category: 'persistence' };
  }
  if (name === 'path' && last > dot) return section === 'submodule' ? null : { why: `${key} names the program of a tool git runs`, category: 'persistence' };
  if (!PROGRAM_NAME.test(name)) return null;
  if (v !== undefined && BOOLEAN.test(v) && BOOLEAN_NAME.test(name)) return null;
  return { why: `${key} names a program git runs later`, category: 'persistence' };
}

/** The first program-running git setting a git argv makes (`git … config KEY VALUE`, `git -c KEY=VALUE …`), or null. */
export function gitConfigHit(argv: string[]): { why: string; category: 'persistence' | 'security-weakening' | 'publishing' } | null {
  if (argv[0] !== 'git') return null;
  const g = parseGitGlobal(argv);
  for (const s of g.settings) {
    const hit = gitProgramKey(s.key, s.env ? undefined : s.value);
    if (hit) return { why: `git ${s.env ? '--config-env' : '-c'} ${hit.why}`, category: hit.category === 'persistence' ? 'security-weakening' : hit.category };
  }
  // T338 round 3: config set by ANY subcommand's own options (`clone -c/--config k=v`, `-ck=v`, `--config=k=v`, and
  // whatever else takes a `section.key=value` word after -c/--config): each key is judged like a `-c` one
  for (const at of g.subs) {
    const args = argv.slice(at + 1);
    // T338 round 4: a subcommand with an option table is read by git's grammar (`clone --conf=k=v`, `--con k=v`,
    // `-qck=v` are --config)
    const p = argv[at] === 'clone' ? parseGitArgs('clone', args) : undefined;
    for (const o of p?.options ?? []) {
      if (o.id !== 'config' || o.negated || o.value === undefined) continue;
      const eq = o.value.indexOf('=');
      const hit = gitProgramKey(eq < 0 ? o.value : o.value.slice(0, eq), eq < 0 ? '' : o.value.slice(eq + 1));
      if (hit) return { why: `git clone ${o.spelled}${o.spelled !== '--config' ? ' (--config)' : ''}: ${hit.why}`, category: hit.category === 'publishing' ? 'publishing' : 'security-weakening' };
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      let kv: string | undefined;
      if (a === '-c' || a === '--config') kv = args[i + 1];
      else if (a.startsWith('--config=')) kv = a.slice(9);
      else if (/^-c[A-Za-z]/.test(a)) kv = a.slice(2);
      if (kv === undefined || !/^[A-Za-z][\w-]*\.[^=]*=/.test(kv)) continue;
      const eq = kv.indexOf('=');
      const hit = gitProgramKey(kv.slice(0, eq), kv.slice(eq + 1));
      if (hit) return { why: `git ${argv[at]} ${a.startsWith('--') ? '--config' : '-c'} ${hit.why}`, category: hit.category === 'publishing' ? 'publishing' : 'security-weakening' };
    }
  }
  for (const at of g.subs) {
    if (argv[at] !== 'config') continue;
    const { writes, rename } = gitConfigWrites(argv.slice(at + 1));
    if (rename) return { why: 'git config renames a section (can turn stored values into program settings)', category: 'persistence' };
    for (const [key, value] of writes) {
      const hit = gitProgramKey(key, value);
      if (hit) return { why: `git config ${hit.why}`, category: hit.category };
    }
  }
  return null;
}

/** T491 round 4: per subcommand, the options whose value is a program git runs (T500: instaweb's server and browser). */
/** Arguments only known at run time that git appends to a command it runs (normalize.ts INPUT_WORD, without the import cycle). */
const GIT_RUN_ARGS = '${__xargs_input__}';
const PROGRAM_OPTIONS: Record<string, string[]> = {
  clone: ['upload-pack'],
  fetch: ['upload-pack'],
  pull: ['upload-pack'],
  'ls-remote': ['upload-pack', 'exec'],
  push: ['receive-pack', 'exec'],
  'send-pack': ['receive-pack', 'exec'],
  archive: ['exec'],
  instaweb: ['httpd', 'browser'],
};
/** Subcommands parsed by their option table here (the ones above, and those whose options hold code: rebase, difftool). */
const PROGRAM_OPTION_SUBS = new Set([...Object.keys(PROGRAM_OPTIONS), 'rebase', 'difftool']);

/**
 * T491: programs a git command line names in its own options. `--upload-pack` / `--receive-pack` / `--exec` (fetch,
 * pull, clone, ls-remote, push, archive; `clone -u`, `ls-remote -u`) run that program instead of git's own: a hit
 * whatever it is. The command lines of `rebase -x/--exec`, `difftool -x/--extcmd`, `bisect run …` and
 * `submodule foreach …` are returned as `nested`, for the caller to judge like any command line.
 * T491 round 4: those subcommands are read by git's parse-options grammar (optionGrammar.ts), so a unique prefix
 * (`--upl=`, `--exe=`) and an attached short value (`-u./x`, `-qu./x`) are the option they spell; an ambiguous or unknown
 * option, or a word only known at run time, is a hit. T500: instaweb `--httpd`/`--browser`, svn `--authors-prog` and
 * daemon `--access-hook` name programs too.
 */
export function gitProgramOptions(argv: string[]): { hit?: string; nested: string[]; elsewhere?: string } {
  const out: { hit?: string; nested: string[]; elsewhere?: string } = { nested: [] };
  if (argv[0] !== 'git') return out;
  const g = parseGitGlobal(argv);
  for (const at of g.subs) {
    const sub = argv[at];
    const args = argv.slice(at + 1);
    // T491 round 4: the subcommands with such options are parsed by git's own grammar over their full option list
    // (optionGrammar.ts: `--upl=` is --upload-pack, `-qu./x` is -q -u ./x); an ambiguous or unknown option, or a word
    // only known at run time, could be one of them: unknown (fail closed)
    const p = sub !== undefined && PROGRAM_OPTION_SUBS.has(sub) ? parseGitArgs(sub, args) : undefined;
    if (p) {
      for (const o of p.options) {
        if (o.negated) continue;
        if (PROGRAM_OPTIONS[sub!]?.includes(o.id)) out.hit ??= `git ${sub} ${o.spelled}${o.spelled !== `--${o.id}` ? ` (--${o.id})` : ''} runs the program ${o.value ?? '(none given)'} in place of git's own`;
        if ((sub === 'rebase' && o.id === 'exec') || (sub === 'difftool' && o.id === 'extcmd')) {
          // (difftool's command gets the two files it compares)
          if (o.value !== undefined) out.nested.push(sub === 'difftool' ? `${o.value} ${GIT_RUN_ARGS} ${GIT_RUN_ARGS}` : o.value);
        }
      }
      out.hit ??= p.problems[0] && `${p.problems[0]} (git takes any unambiguous prefix of an option, so it cannot be told from one that runs a program)`;
      const dyn = args.find((w) => /^[$`]/.test(w));
      if (dyn !== undefined) out.hit ??= `git ${sub} gets the word ${dyn}, only known at run time, which can be an option that runs a program`;
      continue;
    }
    // git svn (Getopt::Long, which also takes unique prefixes): --authors-prog runs a program for every author
    if (sub === 'svn') {
      const ap = args.find((w) => {
        const n = w.replace(/=.*$/, '');
        return n.length > 2 && n.startsWith('--') && 'authors-prog'.startsWith(n.slice(2)) && n.length > '--authors'.length;
      });
      if (ap !== undefined) out.hit ??= `git svn ${ap} runs a program for every author`;
    }
    // T500: git daemon (its own exact `--access-hook=PATH` parsing, daemon.c) runs the hook for every client request
    if (sub === 'daemon') {
      const hook = args.find((w) => w.startsWith('--access-hook='));
      if (hook !== undefined) out.hit ??= `git daemon ${hook} runs that program for every request`;
    }
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      const eq = a.indexOf('=');
      const name = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
      const val = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : args[i + 1];
      if (name === '--upload-pack' || name === '--receive-pack' || (name === '--exec' && sub !== 'rebase') || (name === '-u' && (sub === 'clone' || sub === 'ls-remote'))) {
        out.hit ??= `git ${sub} ${name} runs the program ${val ?? '(next word)'} in place of git's own`;
      }
      if ((sub === 'rebase' && (name === '-x' || name === '--exec')) || (sub === 'difftool' && (name === '-x' || name === '--extcmd'))) {
        if (val !== undefined) out.nested.push(sub === 'difftool' ? `${val} ${GIT_RUN_ARGS} ${GIT_RUN_ARGS}` : val);
      } else if (sub === 'rebase' && /^-x./.test(a)) out.nested.push(a.slice(2));
    }
    // T340 (contain round): git grep -O<cmd> / --open-files-in-pager=<cmd> (any unique prefix from --op) runs <cmd> with
    // the matching files; a short cluster holding O (`-iO…`) is read as -O (fail closed)
    if (sub === 'grep') {
      for (const a of args) {
        if (a === '--') break;
        const name = a.replace(/=[\s\S]*$/, '');
        if (name.length >= 4 && '--open-files-in-pager'.startsWith(name) && a.includes('=')) out.nested.push(`${a.slice(a.indexOf('=') + 1)} ${GIT_RUN_ARGS}`);
        else if (/^-[a-zA-Z]*O./.test(a)) out.nested.push(`${a.slice(a.indexOf('O') + 1)} ${GIT_RUN_ARGS}`);
      }
    }
    // T340 (contain round): filter-branch runs its filters (and --setup) through the shell, in a temporary tree
    if (sub === 'filter-branch') {
      for (let i = 0; i < args.length; i++) {
        const m = /^--(?:(?:env|tree|index|parent|msg|commit|tag-name)-filter|setup)(?:=([\s\S]*))?$/.exec(args[i]!);
        if (!m) continue;
        const v = m[1] ?? args[++i];
        if (v !== undefined) out.nested.push(v);
        out.elsewhere ??= `git filter-branch ${args[i]!.replace(/=[\s\S]*$/, '')} runs code in a temporary tree, for every commit`;
      }
    }
    if (sub === 'submodule' && args.includes('foreach')) out.elsewhere ??= 'git submodule foreach runs its command in every submodule';
    if (sub === 'bisect' && args[0] === 'run' && args.length > 1) out.nested.push(args.slice(1).map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`)).join(' '));
    if (sub === 'submodule') {
      const f = args.indexOf('foreach');
      if (f >= 0) {
        const rest = args.slice(f + 1).filter((w, k, arr) => !(w.startsWith('-') && arr.slice(0, k).every((x) => x.startsWith('-'))));
        if (rest.length) out.nested.push(rest.join(' '));
      }
    }
  }
  return out;
}

// ------------------------------------------------------------ T411: the configuration of another repository

/** Marker a directory walk returns when it stopped at its bound (the caller fails closed). */
export const TOO_LARGE = '\0too-large';

/** [key, value] pairs of a git config file (`[section "sub"]` / `[section.sub]`, `key = value`, bare `key` = true). */
export function parseGitConfigText(text: string): [string, string][] {
  const out: [string, string][] = [];
  let section = '';
  for (const raw of text.replace(/\\\r?\n/g, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const sec = line.match(/^\[\s*([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\](.*)$/);
    if (sec) {
      section = sec[2] !== undefined ? `${sec[1]}.${sec[2].replace(/\\(.)/g, '$1')}` : sec[1]!;
      const rest = sec[3]!.trim();
      if (!rest) continue;
      const kv = rest.match(/^([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/);
      if (kv) out.push([`${section}.${kv[1]}`, unquoteValue(kv[2] ?? 'true')]);
      continue;
    }
    const kv = line.match(/^([A-Za-z][\w-]*)\s*(?:=\s*(.*))?$/);
    if (kv && section) out.push([`${section}.${kv[1]}`, unquoteValue(kv[2] ?? 'true')]);
  }
  return out;
}

function unquoteValue(v: string): string {
  let out = '';
  let q = false;
  for (let i = 0; i < v.length; i++) {
    const c = v[i]!;
    if (c === '\\' && i + 1 < v.length) out += v[++i];
    else if (c === '"') q = !q;
    else if (!q && (c === '#' || c === ';')) break;
    else out += c;
  }
  return out.trim();
}

const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/** The git directory of the repository `dir` is in (walking up), with its work-tree top, or null. */
export function findRepo(dir: string): { gitDir: string; top: string } | null {
  for (let d = path.resolve(dir), k = 0; k < 64; d = path.dirname(d), k++) {
    const dotgit = path.join(d, '.git');
    try {
      const st = fs.statSync(dotgit);
      if (st.isDirectory()) return { gitDir: dotgit, top: d };
      if (st.isFile()) {
        const m = fs.readFileSync(dotgit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
        if (m) return { gitDir: path.resolve(d, m[1]!), top: d };
      }
    } catch {
      /* no .git here */
    }
    // a bare repository (or a git dir named directly): HEAD, config and objects/
    if (fs.existsSync(path.join(d, 'HEAD')) && fs.existsSync(path.join(d, 'config')) && fs.existsSync(path.join(d, 'objects'))) return { gitDir: d, top: d };
    if (path.dirname(d) === d) return null;
  }
  return null;
}

/** The common git directory of a git dir (a linked worktree's `commondir`, else itself). */
function commonDir(gitDir: string): string {
  try {
    const c = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
    if (c) return path.resolve(gitDir, c);
  } catch {
    /* not a linked worktree */
  }
  return path.resolve(gitDir);
}

/**
 * T411: why running git in `dir` (or with `gitDir` as its git dir) runs a program from a repository the user did not
 * set up, or null. The repository the workspace belongs to is the user's and is skipped; any other one (nested in the
 * workspace, e.g. a fixture or a vendored bare repository, or outside it, reached by -C / --git-dir / GIT_DIR / cd) has
 * its config judged key by key with gitProgramKey, and any hook it has counts.
 */
export function foreignRepoHit(dir: string, ws: string, gitDir?: string): string | null {
  const repo = gitDir ? { gitDir: path.resolve(dir, gitDir), top: path.resolve(dir, gitDir) } : findRepo(dir);
  if (!repo) return null;
  const own = findRepo(ws);
  if (own && path.resolve(own.gitDir) === path.resolve(repo.gitDir)) return null; // the workspace's own repository
  const common = commonDir(repo.gitDir);
  if (own && commonDir(own.gitDir) === common) return null; // the same repository through another worktree
  // a submodule of the workspace's repository: its git dir lives in the parent's modules/ and git writes its config
  if (own && within(common, path.join(commonDir(own.gitDir), 'modules'))) return null;
  for (const f of new Set([path.join(common, 'config'), path.join(repo.gitDir, 'config.worktree')])) {
    let text: string;
    try {
      const st = fs.statSync(f);
      if (st.size > 1 << 20) return `${f} is too large to check`;
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    for (const [k, v] of parseGitConfigText(text)) {
      const hit = gitProgramKey(k, v);
      // (a remote URL is ordinary in a repository's own config; only what runs or weakens counts)
      if (hit && hit.category !== 'publishing') return `the repository config ${f} sets ${hit.why}`;
    }
  }
  try {
    const hooks = fs.readdirSync(path.join(common, 'hooks')).filter((h) => !h.endsWith('.sample'));
    if (hooks.length) return `the repository ${common} has hooks (${hooks.slice(0, 3).join(', ')})`;
  } catch {
    /* no hooks dir */
  }
  return null;
}

/** Why a git config file makes git run something (or cannot be checked), or null; a missing file is no source. */
function configFileHit(file: string, label: string): string | null {
  if (file === '/dev/null') return null;
  let st: fs.Stats;
  try {
    st = fs.statSync(file);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? null : `${label} ${file} cannot be read to check it`;
  }
  if (!st.isFile()) return `${label} ${file} is not a file that can be checked`;
  if (st.size > 1 << 20) return `${label} ${file} is too large to check`;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return `${label} ${file} cannot be read to check it`;
  }
  for (const [k, v] of parseGitConfigText(text)) {
    const hit = gitProgramKey(k, v);
    if (hit && hit.category !== 'publishing') return `${label} ${file} sets ${hit.why}`;
  }
  return null;
}

/** Why a git template directory (`--template`, GIT_TEMPLATE_DIR) puts hooks or program settings into the repository, or null. */
function templateHit(dir: string, label: string): string | null {
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return `${label} ${dir} does not exist yet, so what it installs cannot be checked`;
  }
  if (!st.isDirectory()) return `${label} ${dir} is not a directory that can be checked`;
  try {
    const hooks = fs.readdirSync(path.join(dir, 'hooks')).filter((h) => !h.endsWith('.sample'));
    if (hooks.length) return `${label} ${dir} installs hooks (${hooks.slice(0, 3).join(', ')}) that git runs`;
  } catch {
    /* no hooks dir */
  }
  return configFileHit(path.join(dir, 'config'), `${label} ${dir} installs a config:`);
}

/**
 * T411 round 4: every environment variable that changes which repository, config, hooks or programs git uses (git(1)
 * "ENVIRONMENT VARIABLES", git-config(1) "ENVIRONMENT"), and how the floor treats it:
 *  - repo: GIT_DIR (the git dir), GIT_COMMON_DIR (config and hooks are read from it), GIT_WORK_TREE: gitRepoHit judges
 *    the repository they name like a foreign one (a computed value: every repository under the workspace);
 *  - exec: GIT_EXEC_PATH: git runs its subcommands from there (a hit);
 *  - home / file / template / pairs: HOME, XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, GIT_CONFIG_SYSTEM, GIT_CONFIG,
 *    GIT_TEMPLATE_DIR, GIT_CONFIG_PARAMETERS, GIT_CONFIG_COUNT/KEY_n/VALUE_n: the config they add is judged key by key;
 *  - program: GIT_SSH, GIT_SSH_COMMAND, GIT_ASKPASS, SSH_ASKPASS, GIT_EDITOR, GIT_SEQUENCE_EDITOR, GIT_PAGER, PAGER,
 *    EDITOR, VISUAL, GIT_EXTERNAL_DIFF, GIT_MAN_VIEWER, GIT_PROXY_COMMAND: a program git runs (a hit when set to
 *    anything);
 *  - protocol: GIT_ALLOW_PROTOCOL naming `ext` (or computed) lets ext:: URLs (remotes, .gitmodules) run commands.
 * The others (GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_ALTERNATE_OBJECT_DIRECTORIES, GIT_NAMESPACE,
 * GIT_CEILING_DIRECTORIES, GIT_DISCOVERY_ACROSS_FILESYSTEM, GIT_CONFIG_NOSYSTEM, GIT_ATTR_SOURCE …) name data (objects,
 * an index, refs, attributes that only pick drivers the config defines), not a config, hooks or a program; discovery is
 * already followed upward without filesystem bounds (findRepo).
 */
export const GIT_ENV: Readonly<Record<string, 'repo' | 'exec' | 'home' | 'file' | 'template' | 'pairs' | 'program' | 'protocol'>> = {
  GIT_DIR: 'repo',
  GIT_COMMON_DIR: 'repo',
  GIT_WORK_TREE: 'repo',
  GIT_EXEC_PATH: 'exec',
  HOME: 'home',
  XDG_CONFIG_HOME: 'home',
  GIT_CONFIG_GLOBAL: 'file',
  GIT_CONFIG_SYSTEM: 'file',
  GIT_CONFIG: 'file',
  GIT_TEMPLATE_DIR: 'template',
  GIT_CONFIG_PARAMETERS: 'pairs',
  GIT_CONFIG_COUNT: 'pairs',
  GIT_SSH: 'program',
  GIT_SSH_COMMAND: 'program',
  GIT_ASKPASS: 'program',
  SSH_ASKPASS: 'program',
  GIT_EDITOR: 'program',
  GIT_SEQUENCE_EDITOR: 'program',
  GIT_PAGER: 'program',
  PAGER: 'program',
  EDITOR: 'program',
  VISUAL: 'program',
  GIT_EXTERNAL_DIFF: 'program',
  GIT_MAN_VIEWER: 'program',
  GIT_PROXY_COMMAND: 'program',
  GIT_ALLOW_PROTOCOL: 'protocol',
};

/**
 * T338/T411 round 3: the config sources a git invocation reads besides the repository's own config, each judged key by
 * key with gitProgramKey; a source that cannot be read (a computed value, an unreadable or oversized file, a template
 * that does not exist yet) escalates:
 *  - `HOME=` (→ $HOME/.gitconfig, $HOME/.config/git/config) and `XDG_CONFIG_HOME=` (→ …/git/config), as a prefix
 *    assignment or exported anywhere on the line; `GIT_CONFIG_GLOBAL=` / `GIT_CONFIG_SYSTEM=` / `GIT_CONFIG=` files;
 *  - `GIT_CONFIG_PARAMETERS` and `GIT_CONFIG_KEY_<n>` / `GIT_CONFIG_VALUE_<n>` pairs;
 *  - a template directory (`--template[=]DIR` of any subcommand, `GIT_TEMPLATE_DIR=`): its hooks and its config;
 *  - `GIT_WORK_TREE=` only known at run time.
 * `env` holds the assignment words that apply (prefix words and the line's exports), `dirs` where git may run.
 */
export function gitConfigSourceHit(argv: string[], env: string[], dirs: string[]): string | null {
  const unq = (v: string) => v.replace(/^(["'])([\s\S]*)\1$/, '$2');
  const computed = (v: string) => /[$`]/.test(v);
  const resolveIn = (v: string): string[] => {
    const t = v.replace(/^~(?=\/|$)/, os.homedir());
    return path.isAbsolute(t) ? [t] : dirs.map((d) => path.resolve(d, t));
  };
  const keys: [string, string][] = [];
  const pairs = new Map<string, { key?: string; value?: string }>();
  for (const w of env) {
    const m = w.match(/^([A-Za-z_][\w]*)=([\s\S]*)$/);
    if (!m) continue;
    const [, name, raw] = m;
    const v = unq(raw!);
    const file = (f: string[], label: string) => {
      for (const x of f) {
        const why = configFileHit(x, label);
        if (why) return why;
      }
      return null;
    };
    if (name === 'HOME' || name === 'XDG_CONFIG_HOME' || name === 'GIT_CONFIG_GLOBAL' || name === 'GIT_CONFIG_SYSTEM' || name === 'GIT_CONFIG' || name === 'GIT_TEMPLATE_DIR' || name === 'GIT_WORK_TREE') {
      if (computed(v)) return `${name} is only known when the command runs, so the git config it points at cannot be checked`;
      if (!v || name === 'GIT_WORK_TREE') continue;
      let why: string | null = null;
      if (name === 'HOME') why = file(resolveIn(v).flatMap((d) => [path.join(d, '.gitconfig'), path.join(d, '.config', 'git', 'config')]), `HOME=${v} makes git read`);
      else if (name === 'XDG_CONFIG_HOME') why = file(resolveIn(v).map((d) => path.join(d, 'git', 'config')), `XDG_CONFIG_HOME=${v} makes git read`);
      else if (name === 'GIT_TEMPLATE_DIR') for (const d of resolveIn(v)) why ??= templateHit(d, 'the template directory');
      else why = file(resolveIn(v), `${name} makes git read`);
      if (why) return why;
    } else if (GIT_ENV[name!] === 'program') {
      if (v) return `${name}=${v} names a program git runs`;
    } else if (GIT_ENV[name!] === 'protocol') {
      if (computed(v) || /(?:^|:)ext(?::|$)/i.test(v)) return `${name}=${v} lets git run the commands of ext:: URLs`;
    } else if (name === 'GIT_CONFIG_PARAMETERS') {
      if (computed(v)) return 'GIT_CONFIG_PARAMETERS is only known when the command runs';
      for (const p of v.match(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"|\S+/g) ?? []) {
        const kv = unq(p);
        const eq = kv.indexOf('=');
        keys.push(eq < 0 ? [kv, ''] : [kv.slice(0, eq), kv.slice(eq + 1)]);
      }
    } else {
      const kv = name!.match(/^GIT_CONFIG_(KEY|VALUE)_(\d+)$/);
      if (!kv) continue;
      const e = pairs.get(kv[2]!) ?? {};
      if (kv[1] === 'KEY') e.key = v;
      else e.value = v;
      pairs.set(kv[2]!, e);
    }
  }
  for (const e of pairs.values()) if (e.key) keys.push([e.key, e.value ?? '']);
  for (const [k, v] of keys) {
    const hit = gitProgramKey(k, v);
    if (hit) return `the environment sets git config ${hit.why}`;
  }
  // --template[=]DIR on any subcommand (clone, init …): the template's hooks are copied into the new repository;
  // T338 round 4: clone and init read by git's grammar (`--templ=DIR`, `init --temp DIR`)
  const templates: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    const t = a === '--template' ? argv[++i] : a.startsWith('--template=') ? a.slice(11) : undefined;
    if (t !== undefined) templates.push(t);
  }
  for (const at of parseGitGlobal(argv).subs) {
    const sub = argv[at];
    if (sub !== 'clone' && sub !== 'init') continue;
    for (const o of parseGitArgs(sub, argv.slice(at + 1))!.options) if (o.id === 'template' && !o.negated && o.value !== undefined) templates.push(o.value);
  }
  for (const t of new Set(templates)) {
    if (t === '') continue;
    if (computed(t)) return 'git --template names a directory only known when the command runs';
    for (const d of resolveIn(t)) {
      const why = templateHit(d, 'git --template');
      if (why) return why;
    }
  }
  return null;
}

/**
 * T411: every directory a git command on the line may run in (cd/pushd/subshells add, -C applies per git's grammar,
 * `--git-dir` / `GIT_DIR=` name the git dir), checked with foreignRepoHit; `--exec-path=DIR` / `GIT_EXEC_PATH=` make git
 * run its subcommands from DIR. A directory only known at run time checks every repository under the workspace.
 */
export function gitRepoHit(commands: { argv: string[]; head?: string[]; chdir?: string[] }[], cwd: string, ws: string, nestedRepos: () => string[]): string | null {
  const dirs = new Set([cwd]);
  let anywhere = false;
  const unq = (v: string) => v.replace(/^(["'])([\s\S]*)\1$/, '$2');
  const lineEnv = commands.flatMap((c) => [...(c.head ?? []), ...(/^(?:export|declare|typeset|readonly|local)$/.test(c.argv[0] ?? '') ? c.argv.slice(1) : [])]);
  for (const c of commands) {
    const [p, ...args] = c.argv;
    if (p === 'cd' || p === 'pushd') {
      const to = args.find((x) => !/^-[LPe@n]+$/.test(x) && x !== '--');
      if (to === undefined || /[$`~]/.test(to) || /^[+-]/.test(to)) anywhere ||= to !== '-';
      else for (const d of [...dirs]) dirs.add(path.resolve(d, to));
      continue;
    }
    if (p !== 'git') continue;
    // set on this command, or exported/assigned anywhere on the line (union: `export GIT_DIR=x; git log`); the
    // repository and exec-path variables of GIT_ENV
    const env = [...(c.head ?? []), ...lineEnv].map((w) => w.match(/^([A-Za-z_]\w*)=([\s\S]*)$/)).filter((m): m is RegExpMatchArray => !!m && (GIT_ENV[m[1]!] === 'repo' || GIT_ENV[m[1]!] === 'exec')).map((m) => [m[1]!, unq(m[2]!)] as const);
    for (const [k, v] of env) if (k === 'GIT_EXEC_PATH') return `${k} makes git run its subcommands from ${v}`;
    const gitDirs: (string | undefined)[] = env.filter(([k]) => k === 'GIT_DIR').map(([, v]) => v);
    // T411 round 4: GIT_COMMON_DIR is where git reads the config and hooks from (git(1)), whatever the git dir
    const commons = env.filter(([k]) => k === 'GIT_COMMON_DIR').map(([, v]) => v);
    const here = new Set(dirs);
    // T411 round 3/4: the directories the wrappers in front of git run it in (`env -C DIR`, `env --chd=DIR`,
    // `sudo -DDIR` …: SimpleCommand.chdir, by the wrappers' own getopt grammar) move it like `git -C`
    for (const to of c.chdir ?? []) {
      if (/[$`~]/.test(to)) anywhere = true;
      for (const d of [...here]) {
        here.delete(d);
        here.add(path.resolve(d, to));
      }
    }
    // T411/T338 round 3: every other config source this git reads (HOME, XDG_CONFIG_HOME, GIT_CONFIG_*, --template …)
    const src = gitConfigSourceHit(c.argv, [...(c.head ?? []), ...lineEnv], [...here]);
    if (src) return src;
    for (let i = 1; i < c.argv.length; i++) {
      const a = c.argv[i]!;
      if (!a.startsWith('-')) break;
      if (a === '-c') i++;
      else if (a === '-C' && c.argv[i + 1] !== undefined) {
        const to = c.argv[++i]!;
        if (/[$`]/.test(to)) anywhere = true;
        for (const d of [...here]) {
          here.delete(d);
          here.add(path.resolve(d, to));
        }
      } else if (a === '--git-dir' || a.startsWith('--git-dir=')) gitDirs.unshift(a.includes('=') ? a.slice(10) : c.argv[++i]);
      else if (/^--exec-path=/.test(a)) return `git --exec-path makes git run its subcommands from ${a.slice(12)}`;
      else if (a === '--work-tree' || a === '--namespace' || a === '--super-prefix' || a === '--config-env' || a === '--attr-source') i++;
    }
    if (!gitDirs.length) gitDirs.push(undefined);
    if ([...gitDirs, ...commons].some((g) => g !== undefined && /[$`]/.test(g))) anywhere = true;
    for (const d of here) {
      for (const gitDir of gitDirs) {
        const why = foreignRepoHit(d, ws, gitDir);
        if (why) return why;
      }
      for (const common of commons) {
        const why = foreignRepoHit(d, ws, common);
        if (why) return `GIT_COMMON_DIR=${common}: ${why}`;
      }
    }
    if (anywhere) for (const d of nestedRepos()) {
      if (d === TOO_LARGE) return 'git runs in a directory only known at run time, and the workspace is too large to check every repository in it';
      const why = foreignRepoHit(d, ws);
      if (why) return why;
    }
  }
  return null;
}
