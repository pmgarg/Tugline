/**
 * T491/T338/T411 round 4 (review/verified/v18-security.json): THE matcher for long options that tools accept as a
 * unique prefix, and for short options with attached values, so no layer compares option names as exact strings
 * where the tool itself does not.
 *
 * Two grammars, both over a table that lists the tool's FULL option set (per subcommand for git):
 *  - getopt_long (GNU env, sudo, the wrappers of wrappers.ts): an exact name wins; otherwise a unique prefix names
 *    that option; a prefix of two or more options is ambiguous (getopt refuses it).
 *  - git parse-options (parse-options.c parse_long_opt): the same, plus `--no-NAME` negates NAME (also abbreviated:
 *    `--no-upl`), an option named `no-NAME` has a positive form `--NAME` (also abbreviated), and options marked as
 *    aliases (OPT_ALIAS: `--recursive` of `--recurse-submodules`) do not make a prefix ambiguous. Short options cluster
 *    (`-qu./x` is `-q -u ./x`): one that takes a value takes the rest of the word, or the next word; an optional value
 *    is only ever attached. `--` and `--end-of-options` end the options.
 * Callers judge an ambiguous or unknown option as unknown (fail closed: a newer or older tool may read it as one of
 * the candidates), see `problems`.
 */
import { TOOL_OPTION_SPECS } from './toolOptions.js';

export type Arity = 'none' | 'required' | 'optional';

export interface OptionDef {
  /** The option's id: its long name without dashes, or `-x` for a short-only option. */
  id: string;
  arity: Arity;
  /** The long name of the option this one is an alias of (does not count for ambiguity). */
  aliasOf?: string;
}

export interface OptionTable {
  long: Map<string, OptionDef>;
  short: Map<string, OptionDef>;
  /** git parse-options negation rules (`--no-X`, the positive form of `no-X`). */
  git: boolean;
  /** `-NUM` is an option (git archive / grep / log). */
  numeric?: boolean;
  /** Options the table does not know are handed to another parser (difftool → diff): not a problem. */
  passUnknown?: boolean;
}

/**
 * A table from a compact spec: space-separated entries `x,name=` (short x and long name, required value), `name?`
 * (optional, attached value), `name` (flag), `x` / `x=` / `x?` (short only), `name>target` (an alias of target).
 */
export function optionTable(spec: string, o: { git?: boolean; numeric?: boolean; passUnknown?: boolean } = {}): OptionTable {
  const t: OptionTable = { long: new Map(), short: new Map(), git: !!o.git, numeric: o.numeric, passUnknown: o.passUnknown };
  for (const raw of spec.split(/\s+/).filter(Boolean)) {
    const m = raw.match(/^(?:([^,]),)?([^=?>]+)?(=|\?)?(?:>(.+))?$/);
    if (!m) throw new Error(`bad option spec ${raw}`);
    let short: string | undefined = m[1];
    let name: string | undefined = m[2];
    const arity: Arity = m[3] === '=' ? 'required' : m[3] === '?' ? 'optional' : 'none';
    if (!short && name && name.length === 1) {
      short = name;
      name = undefined;
    }
    const def: OptionDef = { id: name ?? `-${short}`, arity, ...(m[4] ? { aliasOf: m[4] } : {}) };
    if (name) t.long.set(name, def);
    if (short) t.short.set(short, def);
  }
  return t;
}

export type LongMatch = { def: OptionDef; negated: boolean } | { ambiguous: string[] } | null;

/**
 * The option a long-option word names (`name` without the dashes and without `=value`; `hasValue`: the word has one),
 * by the table's grammar: getopt_long (an exact name, else a unique prefix), or git's parse_long_opt (parse-options.c),
 * option by option, as `git rev-parse --parseopt` shows (test/git-option-grammar.test.ts compares the two):
 *  - an exact name wins: the name, `no-X` (the negation of X), or `X` for an option named `no-X` (its positive form);
 *  - otherwise every option the word abbreviates is a candidate: X (or the positive form X of `no-X`) by a prefix;
 *    with `no-` in front, the negation of X by a prefix of X; `--n` / `--no` / `--no-` every negation;
 *  - a negation takes no value, and git compares the negated abbreviations with the `=value` still attached, so with a
 *    value only the positive candidates count (`--no-c=v` is the option `no-contains`, `--no-upl=x` is unknown);
 *  - an option X next to an option named `no-X` (branch --contains/--no-contains, config --type/--no-type) is not
 *    negatable (PARSE_OPT_NONEG in git);
 *  - two candidates are ambiguous (also one option's positive and negated forms), except aliases (OPT_ALIAS).
 */
export function matchLong(t: OptionTable, name: string, hasValue = false): LongMatch {
  const exact = t.long.get(name);
  if (exact) return { def: exact, negated: false };
  const negatable = (ln: string) => t.git && !t.long.has(`no-${ln}`);
  if (t.git) {
    const neg = (name.startsWith('no-') && negatable(name.slice(3)) && t.long.get(name.slice(3))) || (!name.startsWith('no-') && t.long.get(`no-${name}`));
    if (neg) return hasValue ? null : { def: neg, negated: true };
  }
  // abbreviations
  const hits = new Map<string, { def: OptionDef; negated: boolean }>();
  for (const [ln, def] of t.long) {
    const key = def.aliasOf ?? ln;
    const target = t.long.get(key) ?? def;
    // an option named no-X is matched as X, negated, by a word without no- (git strips the no- of the option)
    const stripped = t.git && !name.startsWith('no-') && ln.startsWith('no-');
    const long = stripped ? ln.slice(3) : ln;
    if (long.startsWith(name)) hits.set(`${key}:${stripped ? 'n' : 'p'}`, { def: target, negated: stripped });
    if (!t.git || !negatable(ln) || hasValue) continue;
    if ('no-'.startsWith(name)) hits.set(`${key}:${stripped ? 'p' : 'n'}`, { def: target, negated: !stripped });
    else if (name.startsWith('no-') && long.startsWith(name.slice(3))) hits.set(`${key}:n`, { def: target, negated: true });
  }
  const list = [...hits.values()];
  if (list.length === 1) return list[0]!;
  if (!list.length) return null;
  // (shown as written on a command line: the negation of `no-x` is `--x`)
  return { ambiguous: [...new Set(list.map((h) => (!h.negated ? h.def.id : h.def.id.startsWith('no-') ? h.def.id.slice(3) : `no-${h.def.id}`)))] };
}

export interface ParsedOption {
  /** The option's id (long name, or `-x` for a short-only option). */
  id: string;
  /** The value: attached, or the next word for a required one; undefined for a flag or an absent optional value. */
  value?: string;
  negated: boolean;
  /** Index of the word the option is in. */
  at: number;
  /** The word as written. */
  word: string;
  /** How the option itself is spelled in the word (`--upl`, `-u`). */
  spelled: string;
}

export interface ParsedArgs {
  options: ParsedOption[];
  operands: string[];
  /** Words that are ambiguous or unknown options (and why), for the caller to fail closed on. */
  problems: string[];
  /** git: `--help` / `--help-all` (or `-h` where it is no option of the table) was given: git prints usage and runs nothing. */
  help?: boolean;
}

/** Parse `args` (the words after the program or subcommand) by the table's grammar. */
export function parseArgs(args: string[], t: OptionTable, label: string): ParsedArgs {
  const out: ParsedArgs = { options: [], operands: [], problems: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === '--' || (t.git && a === '--end-of-options')) {
      out.operands.push(...args.slice(i + 1));
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      out.operands.push(a);
      continue;
    }
    // parse-options' own help (exact names only): usage is printed and the command does not run
    if (t.git && (a === '--help' || a === '--help-all' || (a === '-h' && !t.short.has('h')))) {
      out.help = true;
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const name = a.slice(2, eq < 0 ? undefined : eq);
      const m = matchLong(t, name, eq >= 0);
      if (!m) {
        if (!t.passUnknown) out.problems.push(`${label} option --${name} is not one this check knows`);
        continue;
      }
      if ('ambiguous' in m) {
        out.problems.push(`${label} option --${name} is ambiguous (${m.ambiguous.map((x) => `--${x}`).join(', ')})`);
        continue;
      }
      if (eq >= 0 && m.def.arity === 'none') {
        // git: "option `x' takes no value" (the command does not run); never read as the option with a value
        out.problems.push(`${label} option --${name} takes no value`);
        continue;
      }
      const at = i;
      let value: string | undefined;
      if (eq >= 0) value = a.slice(eq + 1);
      else if (m.def.arity === 'required' && !m.negated) value = args[++i];
      out.options.push({ id: m.def.aliasOf ?? m.def.id, value, negated: m.negated, at, word: a, spelled: `--${name}` });
      continue;
    }
    // a short-option cluster
    for (let k = 1; k < a.length; k++) {
      const c = a[k]!;
      if (t.numeric && /\d/.test(c)) {
        const n = a.slice(k).match(/^\d+/)![0];
        out.options.push({ id: '-#', value: n, negated: false, at: i, word: a, spelled: `-${n}` });
        k += n.length - 1;
        continue;
      }
      const def = t.short.get(c);
      if (!def) {
        if (!t.passUnknown) out.problems.push(`${label} option -${c} is not one this check knows`);
        break;
      }
      const id = def.aliasOf ?? def.id;
      if (def.arity === 'none') {
        out.options.push({ id, negated: false, at: i, word: a, spelled: `-${c}` });
        continue;
      }
      const rest = a.slice(k + 1);
      if (def.arity === 'optional') out.options.push({ id, value: rest || undefined, negated: false, at: i, word: a, spelled: `-${c}` });
      else if (rest) out.options.push({ id, value: rest, negated: false, at: i, word: a, spelled: `-${c}` });
      else {
        out.options.push({ id, value: args[i + 1], negated: false, at: i, word: a, spelled: `-${c}` });
        i++;
      }
      break;
    }
  }
  return out;
}

// ------------------------------------------------------------ getopt_long tools (final review)

/** Spellings of the same tool (Homebrew's g-prefixed GNU tools, distro names). */
const TOOL_ALIASES: Readonly<Record<string, string>> = { gsed: 'sed', gtar: 'tar', grm: 'rm', gcp: 'cp', gmv: 'mv', gln: 'ln', ginstall: 'install', gtouch: 'touch', gtruncate: 'truncate', gmkdir: 'mkdir', gchmod: 'chmod', gchown: 'chown', gchgrp: 'chgrp', gshred: 'shred', gtee: 'tee', gsort: 'sort', gsplit: 'split', gcsplit: 'csplit', guniq: 'uniq' };
/** Tools whose long options also take `--no-NAME` for a flag NAME (wget adds it to every boolean, curl to its booleans). */
const NEGATING = new Set(['curl', 'wget']);
const TOOL_TABLES = new Map<string, OptionTable | null>();

/** The full option table of a getopt_long tool (toolOptions.ts), or undefined for a tool without one. */
export function toolOptionTable(tool: string): OptionTable | undefined {
  const name = TOOL_ALIASES[tool] ?? tool;
  let t = TOOL_TABLES.get(name);
  if (t === undefined) {
    const spec = TOOL_OPTION_SPECS[name];
    TOOL_TABLES.set(name, (t = spec ? optionTable(spec) : null));
  }
  return t ?? undefined;
}

/**
 * Final review (T352/T356/T501 class): a getopt_long tool's words with every long option in its full spelling (a
 * unique prefix names the option: `curl --dump-h F` is `--dump-header F`, `wget --output-doc=F` is
 * `--output-document=F`, `sed --in-pl` is `--in-place`, `rm --rec` is `--recursive`; `--no-NAME` of a flag for curl and
 * wget), an attached `=value` kept attached. Values are skipped by the table's arity (a required long or short option
 * takes the next word when none is attached), so a value that starts with `--` is not read as an option. An option
 * the table does not know, or a prefix of several, is a `problem`: the caller judges it unknown (fail closed).
 * Words after `--` are operands. Tools without a table are returned as they are.
 */
export function canonLongOptions(tool: string, words: readonly string[]): { words: string[]; problems: string[] } {
  const t = toolOptionTable(tool);
  if (!t) return { words: [...words], problems: [] };
  const name = TOOL_ALIASES[tool] ?? tool;
  const out: string[] = [];
  const problems: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const a = words[i]!;
    if (a === '--') {
      out.push(...words.slice(i));
      break;
    }
    if (a.startsWith('--') && a.length > 2) {
      const eq = a.indexOf('=');
      const given = a.slice(2, eq < 0 ? undefined : eq);
      let m = matchLong(t, given, eq >= 0);
      if ((!m || 'ambiguous' in m) && NEGATING.has(name) && given.startsWith('no-') && eq < 0) {
        const pos = matchLong(t, given.slice(3));
        if (pos && 'def' in pos && pos.def.arity === 'none') m = { def: pos.def, negated: true };
      }
      if (!m) {
        problems.push(`${name} option --${given} is not one this check knows`);
        out.push(a);
        continue;
      }
      if ('ambiguous' in m) {
        problems.push(`${name} option --${given} is ambiguous (${m.ambiguous.map((x) => `--${x}`).join(', ')})`);
        out.push(a);
        continue;
      }
      const full = m.negated ? `--no-${m.def.id}` : `--${m.def.id}`;
      out.push(eq >= 0 ? `${full}${a.slice(eq)}` : full);
      if (eq < 0 && !m.negated && m.def.arity === 'required' && i + 1 < words.length) out.push(words[++i]!);
      continue;
    }
    out.push(a);
    if (a.startsWith('-') && a.length > 1) {
      // a short cluster: a value-taking letter takes the rest of the word, or the next word
      for (let k = 1; k < a.length; k++) {
        const def = t.short.get(a[k]!);
        if (!def) break;
        if (def.arity === 'none') continue;
        if (def.arity === 'required' && k === a.length - 1 && i + 1 < words.length) out.push(words[++i]!);
        break;
      }
    }
  }
  return { words: out, problems };
}

/**
 * T351 final review: the command npm runs for the word `c` (npm 10.9 lib/utils/cmd-list.js deref): camelCase to
 * kebab-case, an exact command, an alias, or a unique abbreviation (the `abbrev` package's rule over the commands and
 * the alias names) and that alias's command. `npm pub` / `npm publ` are `npm publish`.
 */
export function npmCommand(c: string): string | undefined {
  if (!c) return undefined;
  if (/[A-Z]/.test(c)) c = c.replace(/([A-Z])/g, (m) => '-' + m.toLowerCase());
  if (NPM_COMMANDS.includes(c)) return c;
  if (NPM_ALIASES[c]) return NPM_ALIASES[c];
  const words = [...NPM_COMMANDS, ...Object.keys(NPM_ALIASES)];
  const hits = words.filter((w) => w.startsWith(c));
  let a = words.includes(c) ? c : hits.length === 1 ? hits[0] : undefined;
  for (let guard = 0; a !== undefined && NPM_ALIASES[a] && guard < 8; guard++) a = NPM_ALIASES[a];
  return a;
}
const NPM_COMMANDS = ['access', 'adduser', 'audit', 'bugs', 'cache', 'ci', 'completion', 'config', 'dedupe', 'deprecate', 'diff', 'dist-tag', 'docs', 'doctor', 'edit', 'exec', 'explain', 'explore', 'find-dupes', 'fund', 'get', 'help', 'help-search', 'hook', 'init', 'install', 'install-ci-test', 'install-test', 'link', 'll', 'login', 'logout', 'ls', 'org', 'outdated', 'owner', 'pack', 'ping', 'pkg', 'prefix', 'profile', 'prune', 'publish', 'query', 'rebuild', 'repo', 'restart', 'root', 'run-script', 'sbom', 'search', 'set', 'shrinkwrap', 'star', 'stars', 'start', 'stop', 'team', 'test', 'token', 'uninstall', 'unpublish', 'unstar', 'update', 'version', 'view', 'whoami'];
const NPM_ALIASES: Readonly<Record<string, string>> = { author: 'owner', home: 'docs', issues: 'bugs', info: 'view', show: 'view', find: 'search', add: 'install', unlink: 'uninstall', remove: 'uninstall', rm: 'uninstall', r: 'uninstall', un: 'uninstall', rb: 'rebuild', list: 'ls', ln: 'link', create: 'init', i: 'install', it: 'install-test', cit: 'install-ci-test', up: 'update', c: 'config', s: 'search', se: 'search', tst: 'test', t: 'test', ddp: 'dedupe', v: 'view', run: 'run-script', 'clean-install': 'ci', 'clean-install-test': 'install-ci-test', x: 'exec', why: 'explain', la: 'll', verison: 'version', ic: 'ci', innit: 'init', in: 'install', ins: 'install', inst: 'install', insta: 'install', instal: 'install', isnt: 'install', isnta: 'install', isntal: 'install', isntall: 'install', 'install-clean': 'ci', 'isntall-clean': 'ci', hlep: 'help', 'dist-tags': 'dist-tag', upgrade: 'update', udpate: 'update', rum: 'run-script', sit: 'install-ci-test', urn: 'run-script', ogr: 'org', 'add-user': 'adduser' };

const GETOPT_TABLES = new Map<string, OptionTable>();

/** getopt_long's rule over a plain list of long options (`--chdir`, …): the full name, or undefined (unknown or ambiguous). */
export function getoptLong(names: readonly string[], given: string): string | undefined {
  const key = names.join(' ');
  let t = GETOPT_TABLES.get(key);
  if (!t) GETOPT_TABLES.set(key, (t = optionTable(names.map((n) => n.replace(/^--/, '')).join(' '))));
  const m = matchLong(t, given.replace(/^--/, ''));
  return m && 'def' in m ? `--${m.def.id}` : undefined;
}

// ------------------------------------------------------------ git subcommands

/**
 * The options of the git subcommands whose options the floor and the policy judge, from `git <sub> -h` and
 * `git <sub> --git-completion-helper-all` (hidden options) of git 2.43, with the options later gits added (clone
 * --revision / --ref-format, init --ref-format, ls-remote -b/--branches, config --comment/--value/--url/--all/…):
 * a union over versions only makes more prefixes ambiguous, which is judged as unknown. Where git disables
 * abbreviation (archive's local options, difftool) a prefix is still read as the option it abbreviates (older gits,
 * such as git-difftool.perl, took them; reading more never allows more).
 */
const GIT_SPECS: Record<string, [string, { numeric?: boolean; passUnknown?: boolean }?]> = {
  clone: ['v,verbose q,quiet progress reject-shallow n,no-checkout bare naked>bare mirror l,local no-hardlinks s,shared recurse-submodules? recursive?>recurse-submodules j,jobs= template= reference= reference-if-able= dissociate o,origin= b,branch= revision= u,upload-pack= depth= shallow-since= shallow-exclude= single-branch no-tags shallow-submodules separate-git-dir= ref-format= c,config= server-option= 4,ipv4 6,ipv6 filter= also-filter-submodules remote-submodules sparse bundle-uri='],
  init: ['template= bare shared? q,quiet separate-git-dir= b,initial-branch= object-format= ref-format='],
  fetch: ['v,verbose q,quiet all set-upstream a,append atomic upload-pack= f,force m,multiple t,tags n j,jobs= prefetch p,prune P,prune-tags recurse-submodules? dry-run porcelain write-fetch-head k,keep u,update-head-ok progress depth= shallow-since= shallow-exclude= deepen= unshallow refetch submodule-prefix= recurse-submodules-default= update-shallow refmap= o,server-option= 4,ipv4 6,ipv6 negotiation-tip= negotiation-restrict= negotiation-include= negotiate-only filter= auto-maintenance auto-gc>auto-maintenance show-forced-updates write-commit-graph stdin'],
  pull: ['v,verbose q,quiet progress recurse-submodules? r,rebase? n stat summary>stat log? signoff? squash commit edit cleanup= ff ff-only verify verify-signatures autostash s,strategy= X,strategy-option= S,gpg-sign? allow-unrelated-histories all a,append upload-pack= f,force t,tags p,prune j,jobs? dry-run k,keep depth= shallow-since= shallow-exclude= deepen= unshallow update-shallow refmap= o,server-option= 4,ipv4 6,ipv6 negotiation-tip= negotiation-restrict= negotiation-include= compact-summary show-forced-updates set-upstream'],
  'ls-remote': ['q,quiet upload-pack= exec= t,tags h,heads b,branches refs get-url sort= exit-code symref o,server-option='],
  push: ['v,verbose q,quiet repo= all branches>all mirror d,delete tags n,dry-run porcelain f,force force-with-lease? force-if-includes recurse-submodules= thin receive-pack= exec= u,set-upstream progress prune no-verify follow-tags signed? atomic o,push-option= 4,ipv4 6,ipv6'],
  'send-pack': ['v,verbose q,quiet receive-pack= exec= remote= all n,dry-run mirror f,force signed? push-option= progress thin atomic stateless-rpc stdin helper-status force-with-lease? force-if-includes'],
  archive: ['format= prefix= add-file= add-virtual-file= o,output= worktree-attributes v,verbose mtime= l,list remote= exec=', { numeric: true }],
  rebase: ['onto= trailer= keep-base no-verify q,quiet v,verbose n,no-stat signoff committer-date-is-author-date reset-author-date ignore-date>reset-author-date C= ignore-whitespace whitespace= f,force-rebase no-ff continue skip abort quit edit-todo show-current-patch apply m,merge i,interactive preserve-merges rerere-autoupdate empty= k,keep-empty autosquash update-refs S,gpg-sign? autostash x,exec= allow-empty-message r,rebase-merges? fork-point s,strategy= X,strategy-option= root reschedule-failed-exec reapply-cherry-picks'],
  // difftool hands the options it does not know to `git diff`
  difftool: ['g,gui d,dir-diff y,no-prompt symlinks t,tool= tool-help trust-exit-code x,extcmd= no-index', { passUnknown: true }],
  config: ['global system local worktree f,file= blob= get get-all get-regexp get-urlmatch replace-all add unset unset-all rename-section remove-section l,list fixed-value e,edit get-color get-colorbool t,type= no-type bool int bool-or-int bool-or-str path expiry-date z,null name-only includes show-origin show-scope default= comment= value= url= all regexp append'],
  reset: ['q,quiet no-refresh mixed soft hard merge keep recurse-submodules? p,patch N,intent-to-add pathspec-from-file= pathspec-file-nul auto-advance unified= inter-hunk-context='],
  clean: ['q,quiet n,dry-run f,force i,interactive d e,exclude= x X'],
  // (contains/merged are not negatable in git, so `--no-contains` is the option of that name; with/without are hidden)
  branch: ['v,verbose q,quiet t,track? u,set-upstream-to= set-upstream unset-upstream color? r,remotes contains= no-contains= with= without= abbrev? a,all d,delete D m,move M omit-empty c,copy C l,list show-current create-reflog edit-description f,force merged= no-merged= column? sort= points-at= i,ignore-case recurse-submodules format= delete-merged= dry-run forked='],
  // git-instaweb.sh: `git rev-parse --parseopt` (parse-options)
  instaweb: ['l,local p,port= d,httpd= b,browser= m,module-path= stop start restart'],
};

const GIT_TABLES = new Map<string, OptionTable>();

/** The option table of a git subcommand the floor or the policy judges, or undefined. */
export function gitOptionTable(sub: string): OptionTable | undefined {
  const spec = GIT_SPECS[sub];
  if (!spec) return undefined;
  let t = GIT_TABLES.get(sub);
  if (!t) GIT_TABLES.set(sub, (t = optionTable(spec[0], { git: true, ...spec[1] })));
  return t;
}

/** `git SUB ARGS` parsed by git's grammar (undefined for a subcommand without a table). */
export function parseGitArgs(sub: string, args: string[]): ParsedArgs | undefined {
  const t = gitOptionTable(sub);
  return t ? parseArgs(args, t, `git ${sub}`) : undefined;
}

// ------------------------------------------------------------ sqlite3 dot-commands

/** The sqlite3 CLI's dot-commands (shell.c, 3.4x). */
const SQLITE_DOT = ['archive', 'auth', 'backup', 'bail', 'binary', 'cd', 'changes', 'check', 'clone', 'connection', 'crlf', 'databases', 'dbconfig', 'dbinfo', 'dbtotxt', 'dump', 'echo', 'eqp', 'excel', 'exit', 'expert', 'explain', 'filectrl', 'fullschema', 'headers', 'help', 'import', 'imposter', 'indexes', 'intck', 'limit', 'lint', 'load', 'log', 'mode', 'nonce', 'nullvalue', 'once', 'open', 'output', 'parameter', 'print', 'progress', 'prompt', 'quit', 'read', 'recover', 'restore', 'save', 'scanstats', 'schema', 'selftest', 'separator', 'session', 'sha3sum', 'shell', 'show', 'stats', 'system', 'tables', 'timeout', 'timer', 'trace', 'unmodule', 'version', 'vfsinfo', 'vfslist', 'vfsname', 'width', 'www'];

export interface SqliteEffects {
  /** command lines a dot-command runs (`.shell CMD`, `.output |CMD`), with the arguments sqlite gives them */
  commands: string[];
  /** a dot-command runs a program this check cannot name (`.excel`, `.load`, `.www`, `.read FILE`, a computed one) */
  program?: string;
  /** files dot-commands and SQL functions write */
  files: string[];
  /** a write whose file is only known at run time (`.archive`, `.cd`, `.session`, a computed writefile()) */
  unknown?: string;
}

/**
 * T541 (contain round): sqlite3 dot-commands as the CLI reads them. shell.c matches a dot-command by any prefix of its
 * name (`.she`, `.sys`, `.o`, `.out`), so a word that is not a full name stands for every command it is a prefix of
 * (fail closed): `.sh` may be .shell, `.o` .output/.once/.open. The pipe forms (`.output |CMD`, `.once |CMD`,
 * `.import "|CMD"`, `.read |CMD`) run CMD; `writefile('F', …)` in SQL writes F.
 */
export function sqliteEffects(scripts: string[]): SqliteEffects {
  const out: SqliteEffects = { commands: [], files: [] };
  for (const sql of scripts) {
    for (const line of sql.split(/\n|;(?=\s*\.)/)) {
      const m = /^\s*\.(\S*)\s*([\s\S]*)$/.exec(line);
      if (m) {
        const word = m[1]!.toLowerCase();
        const rest = m[2]!;
        const args = [...rest.matchAll(/'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g)].map((x) => x[1] ?? x[2] ?? x[3] ?? '');
        const names = SQLITE_DOT.includes(word) ? [word] : word ? SQLITE_DOT.filter((n) => n.startsWith(word)) : [];
        const is = (...n: string[]) => names.some((x) => n.includes(x));
        const piped = args.find((a) => a.startsWith('|'));
        if (is('shell', 'system')) {
          if (rest.trim()) out.commands.push(rest.trim());
          else out.program ??= `sqlite3 .${word} runs a shell`;
        }
        if (piped !== undefined && is('output', 'once', 'import', 'read')) out.commands.push(`${piped.slice(1)} ${'${__xargs_input__}'}`.trim());
        if (is('excel', 'load', 'www') || (is('once', 'output') && args.some((a) => /^-[ewx]$/.test(a)))) out.program ??= `sqlite3 .${word} runs a program (an editor, a viewer or an extension)`;
        if (is('read') && piped === undefined) out.program ??= `sqlite3 .${word} reads dot-commands (a shell included) from a file`;
        if (is('output', 'once', 'log', 'trace', 'open', 'save', 'backup', 'clone')) {
          const f = args.filter((a) => !a.startsWith('-') && !a.startsWith('|')).pop();
          if (f !== undefined && !/^(?:on|off|stdout|stderr)$/i.test(f)) out.files.push(f);
        }
        if (is('archive', 'cd', 'session', 'dbtotxt', 'recover')) out.unknown ??= `sqlite3 .${word} writes files named at run time`;
        if (/[$`]/.test(word)) out.program ??= 'sqlite3 dot-command only known at run time';
        continue;
      }
      // SQL: the CLI's writefile() and edit() functions
      for (const w of line.matchAll(/\bwritefile\s*\(\s*(?:'([^']*)'|([^,)]*))/gi)) {
        if (w[1] !== undefined) out.files.push(w[1]);
        else out.unknown ??= 'sqlite3 writefile() of a path computed at run time';
      }
      if (/\bedit\s*\(/i.test(line)) out.program ??= 'sqlite3 edit() runs an editor';
    }
  }
  return out;
}
