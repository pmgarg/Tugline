/**
 * N43 (review finding 1): ONE list of the programs the auto-mode read-only fast path accepts, shared with the
 * prefilter's outside-read check, so a program can never be "read-only enough to skip the model" without the floor
 * also knowing that it reads files (`sort ~/.config/gh/hosts.yml` used to be fast-pathed while `cat` of it was a
 * floor hit). Base list: Qwen Code utils/shellAstParser.ts READ_ONLY_ROOT_COMMANDS (c726d2c), without `printenv`
 * (environment dump), `ps` (`ps e` shows process environments), `less`/`more` (they run commands); plus a few
 * file readers and pure utilities.
 */

/** Programs that read the files named in their arguments. */
export const FILE_READERS: readonly string[] = ['awk', 'cat', 'column', 'cut', 'du', 'find', 'grep', 'egrep', 'fgrep', 'head', 'ls', 'rg', 'ripgrep', 'sed', 'sort', 'stat', 'tail', 'tree', 'uniq', 'wc', 'nl', 'tac', 'file', 'md5sum', 'sha1sum', 'sha256sum', 'diff', 'cmp', 'jq', 'realpath', 'readlink', 'git'];

/** Programs that read nothing from the file system (or only what any process can see). */
export const PURE_PROGRAMS: readonly string[] = ['basename', 'cd', 'df', 'dirname', 'echo', 'printf', 'pwd', 'which', 'whoami', 'true', 'false', 'test', '[', 'date', 'uname', 'id', 'hostname', 'seq', 'expr', 'sleep'];

/** Every program the read-only fast path may accept (each still has to pass its per-program rules). */
export const READ_ONLY_PROGRAMS: ReadonlySet<string> = new Set([...FILE_READERS, ...PURE_PROGRAMS]);

/** Readers whose first positional argument is a pattern or a script, not a file. */
export const PATTERN_FIRST: ReadonlySet<string> = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ripgrep', 'ag', 'ack', 'sed', 'awk', 'jq']);

const GREP_VALUES = ['-e', '-f', '-m', '-A', '-B', '-C', '-d', '-D', '--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--label', '--include', '--exclude', '--exclude-dir', '--exclude-from', '--binary-files', '--directories', '--devices', '--group-separator'];
const RG_VALUES = ['-e', '-f', '-g', '-t', '-T', '-m', '-A', '-B', '-C', '-j', '-M', '-E', '-r', '-d', '--regexp', '--file', '--glob', '--iglob', '--type', '--type-not', '--type-add', '--type-clear', '--max-count', '--after-context', '--before-context', '--context', '--threads', '--max-columns', '--encoding', '--replace', '--max-depth', '--pre', '--pre-glob', '--sort', '--sortr', '--max-filesize', '--path-separator', '--color', '--colors', '--context-separator', '--field-match-separator', '--field-context-separator', '--engine', '--ignore-file', '--dfa-size-limit', '--regex-size-limit'];
const AG_VALUES = ['-A', '-B', '-C', '-G', '-g', '-m', '-p', '-W', '--after', '--before', '--context', '--file-search-regex', '--ignore', '--ignore-dir', '--max-count', '--path-to-ignore', '--depth', '--pager', '--width'];
const ACK_VALUES = ['-A', '-B', '-C', '-m', '-g', '--after-context', '--before-context', '--context', '--max-count', '--type', '--ignore-dir', '--noignore-dir', '--ignore-file', '--match', '--output', '--pager', '--type-add', '--type-set', '--type-del'];

/**
 * T161: per search program, the options whose NEXT word is a value (not the pattern, not a file). One list shared by
 * grep and rg made `grep -T K secrets/k` (GNU -T takes no value) swallow the pattern and drop the file. An option not
 * listed takes no value, which errs toward counting a word as a file (harmless) rather than missing a read.
 */
export const SEARCH_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  grep: new Set(GREP_VALUES),
  egrep: new Set(GREP_VALUES),
  fgrep: new Set(GREP_VALUES),
  rg: new Set(RG_VALUES),
  ripgrep: new Set(RG_VALUES),
  ag: new Set(AG_VALUES),
  ack: new Set(ACK_VALUES),
};

/** Per search program, the options that supply the pattern (or say there is none), so every positional is a file. */
export const SEARCH_PATTERN_FLAGS: Readonly<Record<string, readonly string[]>> = {
  grep: ['-e', '-f', '--regexp', '--file'],
  egrep: ['-e', '-f', '--regexp', '--file'],
  fgrep: ['-e', '-f', '--regexp', '--file'],
  rg: ['-e', '-f', '--regexp', '--file', '--files', '--type-list'],
  ripgrep: ['-e', '-f', '--regexp', '--file', '--files', '--type-list'],
  ag: ['-g', '--list-file-types'],
  ack: ['-g', '-f', '--match'],
};

/** Does a search command's argv (after the program) give its pattern by an option? (`--regexp=x` counts too.) */
export function patternByFlag(prog: string, args: readonly string[]): boolean {
  const flags = SEARCH_PATTERN_FLAGS[prog] ?? [];
  return args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith('--') && a.startsWith(f + '=')));
}
