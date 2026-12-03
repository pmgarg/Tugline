/**
 * T340 round 3 (v18-security-2): THE table of programs that run their arguments as a command (wrappers), with each
 * one's option grammar. resolveProgram (normalize.ts) follows them with it; the policy's rule suggestions, the
 * privilege check, the credential and egress checks and the archive extractor's LAUNCHERS all use the same names.
 * There is no second list: a wrapper missing here is a wrapper every layer misses, so add it here.
 *
 * The grammar is getopt's, as these programs use it: options stop at the first operand (or `--`); a short option
 * that takes a value takes the rest of its group or the next word; an optional value (`xargs -i[R]`) is only ever
 * attached; long options take `=VALUE` or (when required) the next word, and may be abbreviated to a unique prefix
 * (getopt_long). An option the table does not know, or an operand that cannot be what the program expects (a
 * timeout duration, a priority, a CPU mask), makes the line unknown: the analysis cannot tell which word runs.
 * T411 round 4: the long-option rule is optionGrammar.ts getoptLong, shared with git's; what a wrapper's options do
 * (`env --chd=DIR`, `sudo -DDIR`) reaches the other layers as SimpleCommand.chdir/…, never by re-reading the words.
 */
import { getoptLong } from './optionGrammar.js';

export type BeforeKind = 'duration' | 'priority' | 'mask' | 'lockfile' | 'root' | 'any' | 'dir';

export interface WrapperSpec {
  /** Short options that take a value (rest of the group, or the next word). */
  short?: string;
  /** Short options whose value is optional and only attached (`xargs -i[R]`, `nsenter -m[FILE]`). */
  optShort?: string;
  /** Short options that are flags. Unset: every other short option is unknown. */
  flags?: string;
  /** Long options that take a value (`=VALUE` or the next word). */
  long?: string[];
  /** Long options whose value is optional (only with `=`). */
  optLong?: string[];
  /** Long options that are flags. */
  longFlags?: string[];
  /** `-NUM` / `--NUM` are options (nice's old adjustment form). */
  numeric?: boolean;
  /** Options are free-form (`valgrind --tool=x`, `firejail --private`): every word starting with `-` is one option. */
  freeform?: boolean;
  /** T344 (contain round): free-form short options, but a long option the table does not know is unknown. */
  strictLong?: boolean;
  /** Operands before the command (timeout DURATION, chrt PRIORITY, taskset MASK, flock FILE, chroot ROOT …). */
  before?: BeforeKind[];
  /** The wrapper only runs a command after this subcommand word (`uv run`, `bundle exec`, `nix develop`). */
  sub?: string[];
  /** Options after which the wrapper runs no command (`taskset -p`, `sudo -l`, `doas -C`, `ionice -p`). */
  noRun?: string[];
  /** Options whose value is shell code (`flock -c`, `nix-shell --run`, `pnpm exec -c` is a flag: see codeFlag). */
  code?: string[];
  /** Options after which the command words are joined and run by a shell (`pnpm exec -c`, `nix develop -c` is argv). */
  shellFlag?: string[];
  /** Options whose value is a file the wrapper itself writes (`time -o`, `strace -o`, `xvfb-run -e`). */
  outputs?: string[];
  /** Options whose value is the directory the command runs in (`env -C`, `sudo -D`, `conda run --cwd`). */
  chdir?: string[];
  /** Options whose value is a new root directory (paths mean something else under it): the line is unknown. */
  root?: string[];
  /** The wrapper runs the command with other privileges (sudo, doas, run0, pkexec …). */
  privileged?: boolean;
  /** The wrapper adds words from its input (xargs, parallel): the command's arguments are only known at run time. */
  input?: boolean;
  /** The wrapper only runs a command when one of these options is given (`runuser -u USER CMD`). */
  requires?: string[];
  /** The command is optional (`caffeinate`, `prlimit`, `ssh-agent`): nothing after the options means nothing runs. */
  optionalCommand?: boolean;
}

const GNU_TIME_LONG = ['--format', '--output'];
const SUDO_LONG = ['--auth-type', '--close-from', '--chdir', '--group', '--host', '--login-class', '--prompt', '--chroot', '--role', '--type', '--command-timeout', '--other-user', '--user'];
const SUDO_FLAGS = ['--askpass', '--background', '--bell', '--edit', '--help', '--set-home', '--login', '--remove-timestamp', '--reset-timestamp', '--list', '--non-interactive', '--preserve-groups', '--stdin', '--shell', '--version', '--validate'];
const SYSTEMD_RUN_LONG = ['--unit', '--property', '--description', '--slice', '--service-type', '--uid', '--gid', '--nice', '--working-directory', '--setenv', '--host', '--machine', '--on-active', '--on-boot', '--on-startup', '--on-unit-active', '--on-unit-inactive', '--on-calendar', '--on-clock-change', '--on-timezone-change', '--timer-property', '--path-property', '--socket-property', '--expand-environment', '--shell-prompt-prefix', '--background', '--json'];
const SYSTEMD_RUN_FLAGS = ['--user', '--system', '--scope', '--remain-after-exit', '--send-sighup', '--same-dir', '--pty', '--pipe', '--quiet', '--verbose', '--no-block', '--wait', '--collect', '--no-ask-password', '--shell', '--slice-inherit', '--ignore-failure', '--help', '--version'];
const UV_RUN_LONG = ['--with', '--with-editable', '--with-requirements', '--python', '--project', '--directory', '--env-file', '--package', '--extra', '--group', '--only-group', '--no-group', '--index', '--default-index', '--index-url', '--extra-index-url', '--find-links', '--index-strategy', '--keyring-provider', '--resolution', '--prerelease', '--fork-strategy', '--exclude-newer', '--link-mode', '--reinstall-package', '--refresh-package', '--upgrade-package', '--config-file', '--cache-dir', '--color', '--python-preference', '--python-platform', '--allow-insecure-host', '--config-setting', '--no-binary-package', '--no-build-package', '--no-build-isolation-package', '--no-extra'];
const UV_RUN_FLAGS = ['--script', '--module', '--isolated', '--active', '--no-active', '--no-sync', '--locked', '--frozen', '--no-dev', '--dev', '--all-extras', '--all-groups', '--no-default-groups', '--only-dev', '--no-editable', '--exact', '--no-project', '--no-env-file', '--upgrade', '--refresh', '--reinstall', '--no-cache', '--offline', '--no-config', '--quiet', '--verbose', '--native-tls', '--no-progress', '--compile-bytecode', '--no-build-isolation', '--no-build', '--no-binary', '--no-sources', '--managed-python', '--no-managed-python', '--no-python-downloads', '--gui-script', '--all-packages', '--help'];
/**
 * GNU parallel (and sem, its --semaphore). T344 (contain round): a long option this table does not know is no longer
 * read as a flag (`--arg-sep ,,,` made `,,,` the program): unknown. `--arg-sep`/`--arg-file-sep` (another `:::`),
 * `--rpl`/`--parens` (other replacement strings) change how the command line is built: unknown (PARALLEL_UNKNOWN).
 */
const PARALLEL: WrapperSpec = {
  short: 'jSPXIEdaLlnNsCMm',
  freeform: true,
  strictLong: true,
  long: ['--jobs', '--sshlogin', '--joblog', '--results', '--delimiter', '--arg-file', '--colsep', '--max-args', '--timeout', '--workdir', '--tmpdir', '--replace', '--basefile', '--return', '--transfer-file', '--env', '--sshloginfile', '--memfree', '--load', '--nice', '--retries', '--halt', '--delay', '--tag-string', '--tagstring', '--arg-sep', '--arg-file-sep', '--rpl', '--parens', '--seqreplace', '--sshdelay', '--block', '--block-size', '--recstart', '--recend', '--group-by', '--ctagstring', '--termseq', '--limit', '--max-replace-args', '--max-chars', '--max-procs', '--memsuspend', '--template', '--slf', '--wd', '--id', '--semaphorename', '--semaphoretimeout', '--st', '--header', '--eof', '--profile', '--retry-failed-from', '--sqlmaster', '--sqlworker', '--sqlandworker'],
  longFlags: ['--keep-order', '--tag', '--ctag', '--line-buffer', '--lb', '--group', '--ungroup', '--verbose', '--dry-run', '--dryrun', '--null', '--pipe', '--pipepart', '--quote', '--eta', '--progress', '--bar', '--no-notice', '--will-cite', '--xargs', '--plus', '--link', '--shuf', '--nonall', '--onall', '--trim', '--noswap', '--semaphore', '--fg', '--bg', '--wait', '--compress', '--files', '--resume', '--resume-failed', '--retry-failed', '--csv', '--tty', '--open-tty', '--version', '--help', '--silent', '--no-run-if-empty', '--show-limits', '--use-cpus-instead-of-cores', '--use-cores-instead-of-threads', '--use-sockets-instead-of-threads', '--number-of-cpus', '--number-of-cores', '--number-of-threads', '--number-of-sockets', '--linebuffer', '--cat', '--fifo', '--regexp', '--round-robin', '--roundrobin', '--joblog-append', '--halt-on-error', '--sshlogin-file', '--citation', '--bibtex', '--keeporder', '--interactive', '--controlmaster', '--quote-arg', '--shellquote', '--tmux', '--tmuxpane', '--unsafe', '--embed'],
  input: true,
};
/** Parallel options that change how the command line is built from the input: the line is unknown. */
const PARALLEL_UNKNOWN = /^--(?:arg-sep|arg-file-sep|rpl|parens|template|tmux|tmuxpane|embed|plus|shellquote|onall|nonall|sqlmaster|sqlworker|sqlandworker)$/;

/** The wrappers (program name, lower case, as `progName` gives it). */
export const WRAPPERS: Readonly<Record<string, WrapperSpec>> = {
  // `command` (its -v/-V only look a name up) and `env` (assignments, -S code) have their own code in resolveProgram
  command: { flags: 'pvV' },
  env: { short: 'uCSa', flags: 'i0v', long: ['--unset', '--chdir', '--split-string', '--argv0'], optLong: ['--default-signal', '--ignore-signal', '--block-signal'], longFlags: ['--ignore-environment', '--null', '--debug', '--list-signal-handling', '--help', '--version'], chdir: ['-C', '--chdir'], code: ['-S', '--split-string'] },
  builtin: { flags: '' },
  exec: { short: 'a', flags: 'cl' },
  nohup: { flags: '', longFlags: ['--help', '--version'] },
  time: { short: 'fo', flags: 'apvq', long: GNU_TIME_LONG, longFlags: ['--append', '--portability', '--verbose', '--quiet', '--help', '--version'], outputs: ['-o', '--output'] },
  nice: { short: 'n', flags: '', long: ['--adjustment'], longFlags: ['--help', '--version'], numeric: true },
  ionice: { short: 'cnpPu', flags: 't', long: ['--class', '--classdata', '--pid', '--pgid', '--uid'], longFlags: ['--ignore', '--help', '--version'], noRun: ['-p', '-P', '-u', '--pid', '--pgid', '--uid'], optionalCommand: true },
  chrt: { short: 'TPD', flags: 'abdfiorRevmp', long: ['--sched-runtime', '--sched-period', '--sched-deadline'], longFlags: ['--all-tasks', '--batch', '--deadline', '--fifo', '--idle', '--other', '--rr', '--reset-on-fork', '--ext', '--verbose', '--max', '--pid', '--help', '--version'], before: ['priority'], noRun: ['-p', '--pid', '-m', '--max'] },
  taskset: { flags: 'acp', longFlags: ['--all-tasks', '--cpu-list', '--pid', '--help', '--version'], before: ['mask'], noRun: ['-p', '--pid'] },
  setsid: { flags: 'cfw', longFlags: ['--ctty', '--fork', '--wait', '--help', '--version'] },
  chronic: { flags: 'ev' },
  caffeinate: { short: 'tw', flags: 'dimsu', optionalCommand: true },
  stdbuf: { short: 'ioe', long: ['--input', '--output', '--error'], longFlags: ['--help', '--version'] },
  timeout: { short: 'sk', flags: 'v', long: ['--signal', '--kill-after'], longFlags: ['--preserve-status', '--foreground', '--verbose', '--help', '--version'], before: ['duration'] },
  unbuffer: { flags: 'p' },
  busybox: { flags: '' },
  eatmydata: { flags: '' },
  nocache: { short: 'n', flags: 'D' },
  catchsegv: { flags: '' },
  tini: { short: 'pe', flags: 'svwgl' },
  'dumb-init': { short: 'r', flags: 'cv', longFlags: ['--single-child', '--verbose', '--version', '--help'], long: ['--rewrite'] },
  sudo: { short: 'aCcDgpRrTtUu', optShort: 'h', flags: 'ABbEeHiKklNnPSsVv', long: SUDO_LONG, optLong: ['--preserve-env'], longFlags: SUDO_FLAGS, noRun: ['-l', '-v', '-k', '-K', '-V', '-e', '--list', '--validate', '--remove-timestamp', '--reset-timestamp', '--version', '--edit', '--help'], chdir: ['-D', '--chdir'], root: ['-R', '--chroot'], privileged: true, optionalCommand: true },
  doas: { short: 'uC', flags: 'nsL', noRun: ['-C', '-L'], privileged: true, optionalCommand: true },
  run0: { short: 'ugD', flags: 'hi', long: ['--user', '--group', '--chdir', '--nice', '--setenv', '--property', '--description', '--slice', '--unit', '--machine', '--background', '--shell-prompt-prefix', '--lightweight', '--area'], longFlags: ['--no-ask-password', '--slice-inherit', '--pty', '--pipe', '--via-shell', '--empower', '--help', '--version'], chdir: ['-D', '--chdir'], privileged: true, optionalCommand: true },
  pkexec: { flags: '', long: ['--user'], longFlags: ['--disable-internal-agent', '--keep-cwd', '--help', '--version'], privileged: true },
  runuser: { short: 'ugGcsw', flags: 'flmpPh', long: ['--user', '--group', '--supp-group', '--command', '--session-command', '--shell', '--whitelist-environment'], longFlags: ['--fast', '--login', '--preserve-environment', '--pty', '--help', '--version'], requires: ['-u', '--user'], privileged: true },
  xargs: { short: 'aEIdLnPs', optShort: 'eil', flags: '0oprtx', long: ['--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-chars', '--process-slot-var'], optLong: ['--eof', '--replace', '--max-lines'], longFlags: ['--null', '--interactive', '--no-run-if-empty', '--verbose', '--exit', '--show-limits', '--open-tty', '--help', '--version'], input: true },
  parallel: PARALLEL,
  // T344 (contain round): sem is parallel --semaphore
  sem: { ...PARALLEL, input: undefined },
  flock: { short: 'wEc', flags: 'sexnuoFhV', long: ['--wait', '--timeout', '--conflict-exit-code', '--command'], longFlags: ['--shared', '--exclusive', '--unlock', '--nonblock', '--nb', '--close', '--no-fork', '--verbose', '--help', '--version'], before: ['lockfile'], code: ['-c', '--command'] },
  strace: { short: 'eopsuabIXPSOEnA', freeform: true, long: ['--output', '--signal', '--trace', '--user', '--string-limit', '--env', '--attach', '--trace-path', '--decode-fds', '--status', '--quiet', '--silence', '--absolute-timestamps', '--timestamps', '--summary-sort-by', '--columns'], noRun: ['-p', '--attach'], outputs: ['-o', '--output'] },
  ltrace: { short: 'eopsuaAnDlFxLSwrRT', freeform: true, long: ['--output', '--library', '--config', '--align', '--indent'], noRun: ['-p'], outputs: ['-o', '--output'] },
  chroot: { flags: '', long: ['--userspec', '--groups'], longFlags: ['--skip-chdir', '--help', '--version'], before: ['root'] },
  unshare: { short: 'RwSGl', optShort: 'muinpCTU', flags: 'fhVrc', long: ['--root', '--wd', '--setuid', '--setgid', '--map-user', '--map-group', '--map-users', '--map-groups', '--propagation', '--setgroups', '--monotonic', '--boottime', '--load-interp'], optLong: ['--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time', '--mount-proc', '--kill-child', '--map-auto'], longFlags: ['--fork', '--map-root-user', '--map-current-user', '--keep-caps', '--help', '--version'], chdir: ['-w', '--wd'], root: ['-R', '--root'] },
  nsenter: { short: 'tSG', optShort: 'muinpCTUrwW', flags: 'aFZe', long: ['--target', '--setuid', '--setgid'], optLong: ['--mount', '--uts', '--ipc', '--net', '--pid', '--cgroup', '--user', '--time', '--root', '--wd', '--wdns', '--env'], longFlags: ['--all', '--no-fork', '--preserve-credentials', '--follow-context', '--user-parent', '--help', '--version'], root: ['-r', '--root'], chdir: ['-w', '--wd'] },
  numactl: { short: 'NmCpiPw', flags: 'labHsS', long: ['--cpunodebind', '--membind', '--physcpubind', '--preferred', '--interleave', '--preferred-many', '--weighted-interleave', '--huge'], longFlags: ['--localalloc', '--all', '--balancing', '--hardware', '--show', '--help'] },
  firejail: { freeform: true },
  cgexec: { short: 'g', flags: '', longFlags: ['--sticky'] },
  torify: { flags: '' },
  torsocks: { short: 'upaP', flags: 'idq', longFlags: ['--isolate', '--quiet', '--debug', '--help', '--version'], long: ['--user', '--pass', '--address', '--port'] },
  tsocks: { flags: '' },
  proxychains: { short: 'f', flags: 'q' },
  proxychains4: { short: 'f', flags: 'q' },
  fakeroot: { short: 'lsib', flags: 'uhv', long: ['--lib', '--faked'], longFlags: ['--unknown-is-real', '--help', '--version'] },
  proot: { short: 'rbmqwkvRSip', flags: '0VhL', long: ['--rootfs', '--bind', '--mount', '--qemu', '--cwd', '--kernel-release', '--verbose', '--root-id', '--kill-on-exit'], longFlags: ['--link2symlink', '--help', '--version'], chdir: ['-w', '--cwd'], root: ['-r', '-R', '-S', '--rootfs'] },
  prlimit: { short: 'po', optShort: 'cdefilmnqrstuvxy', long: ['--pid', '--output'], optLong: ['--core', '--data', '--nice', '--fsize', '--sigpending', '--memlock', '--rss', '--nofile', '--msgqueue', '--rtprio', '--stack', '--cpu', '--nproc', '--as', '--locks', '--rttime'], longFlags: ['--noheadings', '--raw', '--verbose', '--help', '--version'], noRun: ['-p', '--pid'], optionalCommand: true },
  setpriv: { flags: 'dhV', long: ['--reuid', '--regid', '--ruid', '--rgid', '--euid', '--egid', '--groups', '--inh-caps', '--ambient-caps', '--bounding-set', '--securebits', '--pdeathsig', '--selinux-label', '--apparmor-profile', '--landlock-access', '--landlock-rule', '--ptracer'], longFlags: ['--nnp', '--no-new-privs', '--clear-groups', '--keep-groups', '--init-groups', '--reset-env', '--dump', '--list-caps', '--help', '--version'], noRun: ['-d', '--dump', '--list-caps'] },
  faketime: { flags: 'mf', long: ['--date-prog'], longFlags: ['--exclude-monotonic', '--help', '--version'], before: ['any'] },
  'systemd-run': { short: 'upEHM', flags: 'rdtPqGSh', long: SYSTEMD_RUN_LONG, longFlags: SYSTEMD_RUN_FLAGS, chdir: ['--working-directory'] },
  cpulimit: { short: 'lpePc', flags: 'zikqrvh', long: ['--limit', '--pid', '--exe', '--path', '--cpu', '--signal'], longFlags: ['--lazy', '--include-children', '--kill', '--restore', '--verbose', '--quiet', '--help'], noRun: ['-p', '-e', '-P', '--pid', '--exe', '--path'] },
  'xvfb-run': { short: 'efnpsw', flags: 'alh', long: ['--error-file', '--auth-file', '--server-num', '--xauth-protocol', '--server-args', '--wait'], longFlags: ['--auto-servernum', '--listen-tcp', '--help'], outputs: ['-e', '--error-file', '-f', '--auth-file'] },
  'dbus-run-session': { flags: '', long: ['--config-file', '--dbus-daemon'], longFlags: ['--help', '--version'] },
  'ssh-agent': { short: 'aEPOt', flags: 'cDdsk', noRun: ['-k'], optionalCommand: true },
  // runners that run a command after a subcommand word
  uv: { sub: ['run'], short: 'pwi', flags: 'qvm', long: UV_RUN_LONG, longFlags: UV_RUN_FLAGS, chdir: ['--directory'] },
  poetry: { sub: ['run'], short: 'CP', flags: 'qvn', long: ['--directory', '--project'], longFlags: ['--quiet', '--verbose', '--no-interaction', '--no-ansi', '--ansi', '--no-plugins', '--no-cache'], chdir: ['-C', '--directory'] },
  pipenv: { sub: ['run'], flags: '' },
  pdm: { sub: ['run'], short: 'p', flags: 'svq', long: ['--project', '--venv'], longFlags: ['--site-packages', '--verbose', '--quiet', '--recreate', '--skip'] },
  hatch: { sub: ['run'], short: 'e', flags: 'vq', long: ['--env'], longFlags: ['--verbose', '--quiet'] },
  rye: { sub: ['run'], flags: 'vq', long: ['--pyproject'], longFlags: ['--verbose', '--quiet'] },
  pixi: { sub: ['run', 'exec'], short: 'e', flags: 'vq', long: ['--environment', '--manifest-path', '--spec', '--with'], longFlags: ['--frozen', '--locked', '--verbose', '--quiet', '--clean-env', '--force-reinstall'] },
  conda: { sub: ['run'], short: 'np', flags: 'v', long: ['--name', '--prefix', '--cwd'], longFlags: ['--no-capture-output', '--live-stream', '--debug-wrapper-scripts', '--verbose'], chdir: ['--cwd'] },
  mamba: { sub: ['run'], short: 'np', flags: 'v', long: ['--name', '--prefix', '--cwd'], longFlags: ['--no-capture-output', '--live-stream', '--debug-wrapper-scripts', '--verbose'], chdir: ['--cwd'] },
  micromamba: { sub: ['run'], short: 'npa', flags: 'v', long: ['--name', '--prefix', '--cwd', '--attach'], longFlags: ['--clean-env', '--detach', '--verbose'], chdir: ['--cwd'] },
  // package runners: the package's binary is the program (T441 round 3: `npx prettier --write .` is `prettier …`)
  npx: { short: 'pcw', flags: 'yqn', long: ['--package', '--call', '--shell', '--registry', '--cache', '--userconfig', '--loglevel', '--prefix', '--workspace'], longFlags: ['--yes', '--no', '--quiet', '--ignore-existing', '--no-install', '--silent', '--prefer-offline', '--prefer-online', '--offline', '--legacy-peer-deps', '--workspaces', '--include-workspace-root'], code: ['-c', '--call'] },
  pnpx: { short: 'p', flags: 'sc', long: ['--package'], longFlags: ['--silent', '--shell-mode'], shellFlag: ['-c', '--shell-mode'] },
  bunx: { short: 'p', flags: '', long: ['--package'], longFlags: ['--bun', '--silent', '--verbose', '--no-install'] },
  yarn: { sub: ['dlx', 'exec'], short: 'p', flags: 'q', long: ['--package', '--cwd'], longFlags: ['--quiet'], chdir: ['--cwd'] },
  bundle: { sub: ['exec'], flags: '', long: ['--gemfile'], longFlags: ['--keep-file-descriptors'] },
  pnpm: { sub: ['exec', 'dlx'], short: 'C', flags: 'rc', long: ['--dir', '--filter', '--workspace-concurrency', '--reporter', '--loglevel'], longFlags: ['--recursive', '--parallel', '--no-bail', '--workspace-root', '--shell-mode', '--silent', '--report-summary', '--resume-from'], shellFlag: ['-c', '--shell-mode'], chdir: ['-C', '--dir'] },
  direnv: { sub: ['exec'], flags: '', before: ['dir'] },
  pyenv: { sub: ['exec'], flags: '' },
  rbenv: { sub: ['exec'], flags: '' },
  nodenv: { sub: ['exec'], flags: '' },
  asdf: { sub: ['exec'], flags: '' },
  mise: { sub: ['exec', 'x'], short: 'C', flags: 'q', long: ['--cd', '--jobs'], longFlags: ['--raw', '--quiet', '--verbose'], chdir: ['-C', '--cd'] },
  nix: { sub: ['develop', 'shell'], freeform: true, code: [] },
  // final review (T340): perf stat / record / trace run their command (record -o writes the profile, --pre/--post are
  // shell commands); parse-options' grammar (prefixes, clusters), the options of perf 6.x
  perf: { sub: ['stat', 'record', 'trace', 'sched', 'mem', 'c2c', 'kmem', 'kvm', 'lock', 'timechart', 'ftrace', 'iostat'], short: 'epGtCrxoIMDuFmjk', flags: 'aAbBdgnNqsvRiPWHlUfK', long: ['--event', '--pid', '--tid', '--cgroup', '--cpu', '--repeat', '--field-separator', '--output', '--interval-print', '--metrics', '--delay', '--log-fd', '--pre', '--post', '--freq', '--count', '--mmap-pages', '--call-graph', '--uid', '--branch-filter', '--switch-output', '--filter', '--clockid', '--affinity', '--max-size', '--aux-sample', '--duration', '--expr', '--sort', '--time', '--input', '--for-each-cgroup', '--td-level', '--topdown', '--iostat', '--control', '--user-regs', '--intr-regs'], longFlags: ['--all-cpus', '--no-aggr', '--big-num', '--scale', '--detailed', '--null', '--sync', '--verbose', '--quiet', '--no-inherit', '--per-socket', '--per-die', '--per-core', '--per-thread', '--per-node', '--metric-only', '--raw-counts', '--append', '--realtime', '--no-buffering', '--stat', '--data', '--timestamp', '--period', '--sample-cpu', '--no-samples', '--force', '--no-bpf-event', '--all-user', '--all-kernel', '--no-buildid', '--no-buildid-cache', '--overwrite', '--help', '--version'], outputs: ['-o', '--output'], code: ['--pre', '--post'] },
  // final review (T340): valgrind runs its program; --log-file=F / --xml-file=F write F
  valgrind: { freeform: true, optLong: ['--log-file', '--xml-file'], outputs: ['--log-file', '--xml-file'] },
  // final review (T340): entr runs its utility on every change (-s: the first argument through $SHELL)
  entr: { flags: 'acdnprz', shellFlag: ['-s'] },
  setarch: { short: '', flags: 'vRFZLXBIST3h', longFlags: ['--verbose', '--addr-no-randomize', '--fdpic-funcptrs', '--mmap-page-zero', '--addr-compat-layout', '--read-implies-exec', '--32bit', '--short-inode', '--whole-seconds', '--sticky-timeouts', '--3gb', '--4gb', '--uname-2.6', '--list', '--show', '--help', '--version'], before: ['any'] },
  linux32: { flags: 'vRFZLXBIST3h', longFlags: ['--verbose', '--addr-no-randomize', '--3gb', '--4gb', '--uname-2.6', '--help', '--version'] },
  linux64: { flags: 'vRFZLXBIST3h', longFlags: ['--verbose', '--addr-no-randomize', '--3gb', '--4gb', '--uname-2.6', '--help', '--version'] },
};

// final review (T340): Homebrew's g-prefixed GNU tools (macOS) are the same programs with the same grammar
for (const n of ['timeout', 'nice', 'nohup', 'stdbuf', 'env', 'xargs', 'time', 'chroot']) (WRAPPERS as Record<string, WrapperSpec>)[`g${n}`] = WRAPPERS[n]!;

/** Every wrapper's name (for the layers that only need to know a word is one). */
export const WRAPPER_NAMES: ReadonlySet<string> = new Set(Object.keys(WRAPPERS));

/** Wrappers that run the command with other privileges (sudo, doas, run0, pkexec, runuser). */
export const PRIVILEGED_WRAPPERS: ReadonlySet<string> = new Set(Object.entries(WRAPPERS).filter(([, s]) => s.privileged).map(([n]) => n));

/** Is `name` a wrapper (the table's own entries; `uv` and the other runners only with their subcommand word)? */
export function isWrapper(name: string, next?: string): boolean {
  const s = WRAPPERS[name];
  return !!s && (!s.sub || (next !== undefined && s.sub.includes(next)));
}

/**
 * T350: a GNU timeout DURATION as coreutils accepts it (strtod: decimal or hex floats, `inf`/`infinity`, an optional
 * sign and leading blanks; then one of the suffixes s/m/h/d). `nan` and negative values are refused by timeout.
 */
export function isDuration(w: string): boolean {
  return /^\s*\+?(?:(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?|0[xX](?:[0-9a-fA-F]+\.?[0-9a-fA-F]*|\.[0-9a-fA-F]+)(?:[pP][+-]?\d+)?|inf(?:inity)?)[smhd]?$/i.test(w);
}

/** What following one wrapper's words found besides the next program. */
export interface WrapperEffects {
  /** Why the line is only known at run time (an unknown option, an operand that cannot be parsed, a new root). */
  why?: string;
  /** Shell code the wrapper runs (`flock -c CODE`, `env -S STRING`). */
  code: string[];
  /** Files the wrapper itself writes (`time -o F`). */
  outputs: { path: string; by: string }[];
  /** Directories the command runs in (`env -C DIR`), in order. */
  chdir: string[];
  /** The command words are joined and run by a shell (`pnpm exec -c`). */
  shell?: boolean;
  /** Replacement strings xargs/parallel substitute from their input (`-I{}`), for the command's words. */
  replace?: string[];
}

/** The long option `a` names (exact, or a unique prefix among the wrapper's long options: getopt_long), or undefined. */
function longName(spec: WrapperSpec, a: string): string | undefined {
  return getoptLong([...(spec.long ?? []), ...(spec.optLong ?? []), ...(spec.longFlags ?? [])], a);
}

/**
 * The index of the first word after wrapper `t[i]`'s own options and operands (the program it runs), or -1 when it
 * runs none (`taskset -p PID`, `sudo -l`, a bare `caffeinate`). Effects are added to `fx`.
 */
export function skipWrapper(t: string[], i: number, fx: WrapperEffects): number {
  const name = t[i]!.replace(/^.*\//, '').toLowerCase();
  const spec = WRAPPERS[name];
  if (!spec) return i;
  let j = i + 1;
  if (spec.sub) {
    // runner global options may come before the subcommand (`poetry -C dir run`, `pnpm --filter x exec`)
    const whyBefore = fx.why;
    j = parseOptions(t, j, spec, name, fx, true);
    if (j < 0) return -1;
    if (!spec.sub.includes(t[j] ?? '')) {
      // not the wrapping subcommand (`yarn --version`, `pnpm install`): the program itself runs, so an option this
      // table does not know is not a reason to call the line unknown, unless a wrapping subcommand word still follows
      // (an unknown option might have taken the words before it as its value)
      if (!t.slice(i + 1).some((w) => spec.sub!.includes(w))) fx.why = whyBefore;
      return -2;
    }
    j++;
  }
  // `runuser` without -u is su's grammar (a shell; its -c code is shellCode's)
  if (spec.requires && !t.slice(j).some((a, k) => spec.requires!.includes(a) || (k < 8 && spec.requires!.some((r) => r.length === 2 && a.startsWith(r) && a.length > 2)))) return -2;
  j = parseOptions(t, j, spec, name, fx, false);
  if (j < 0) return -1;
  for (const kind of spec.before ?? []) {
    const w = t[j];
    if (w === undefined) return -1;
    if (/[$`]/.test(w) && kind !== 'lockfile' && kind !== 'any') fx.why ??= `${name} ${kind} only known at run time (${w})`;
    else if (kind === 'duration' && !isDuration(w)) fx.why ??= `timeout duration ${JSON.stringify(w)} cannot be parsed`;
    else if (kind === 'priority' && !/^[+-]?\d+$/.test(w)) fx.why ??= `chrt priority ${JSON.stringify(w)} cannot be parsed`;
    else if (kind === 'mask' && !/^(?:0[xX])?[0-9a-fA-F,]+$|^[\d,:\-]+$/.test(w)) fx.why ??= `taskset mask ${JSON.stringify(w)} cannot be parsed`;
    else if (kind === 'root') fx.why ??= `${name} runs the command under another root directory (${w})`;
    else if (kind === 'dir') fx.chdir.push(w);
    if (kind === 'lockfile') {
      // flock FD (a number and nothing else) locks a descriptor and runs nothing; flock FILE -c CODE runs CODE
      if (/^\d+$/.test(w) && t[j + 1] === undefined) return -1;
      fx.outputs.push({ path: w, by: 'flock (creates its lock file)' });
      const c = t[j + 1];
      if (c === '-c' || c === '--command' || (c !== undefined && c.startsWith('--c') && '--command'.startsWith(c.split('=')[0]!) && c.length > 3)) {
        const v = c.includes('=') ? c.slice(c.indexOf('=') + 1) : t[j + 2];
        if (v !== undefined) fx.code.push(v);
        return -1;
      }
    }
    j++;
  }
  if (j >= t.length) return -1;
  return j;
}

/** getopt over a wrapper's options from `j`; returns the index of the first operand (-1: runs nothing). */
function parseOptions(t: string[], j: number, spec: WrapperSpec, name: string, fx: WrapperEffects, beforeSub: boolean): number {
  const value = (opt: string, v: string | undefined) => {
    if (v === undefined) return;
    if (spec.code?.includes(opt)) fx.code.push(v);
    if (spec.outputs?.includes(opt)) fx.outputs.push({ path: v, by: `${name} ${opt}` });
    if (spec.chdir?.includes(opt)) fx.chdir.push(v);
    if (spec.root?.includes(opt)) fx.why ??= `${name} ${opt} runs the command under another root directory`;
    if (name === 'xargs' && (opt === '-I' || opt === '-i' || opt === '--replace')) (fx.replace ??= []).push(v === '' ? '{}' : v);
    if ((name === 'parallel' || name === 'sem') && (opt === '-I' || opt === '--replace' || opt === '--seqreplace')) (fx.replace ??= []).push(v);
  };
  if ((name === 'parallel' || name === 'sem') && t.slice(j).some((a) => PARALLEL_UNKNOWN.test(longName(spec, a.replace(/=[\s\S]*$/, '')) ?? ''))) fx.why ??= `${name} builds the command line with options this check does not model (--arg-sep, --rpl …)`;
  while (j < t.length) {
    const a = t[j]!;
    if (a === '--') return beforeSub ? j : j + 1;
    if (!a.startsWith('-') || a === '-') return j;
    if (/[$`]/.test(a)) fx.why ??= `${name} option only known at run time (${a})`;
    if (spec.numeric && /^--?\d+$/.test(a)) {
      j++;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      const given = eq > 0 ? a.slice(0, eq) : a;
      const full = longName(spec, given);
      if (!full) {
        if (!spec.freeform || spec.strictLong) fx.why ??= `${name} option ${given} is not one this check knows`;
        j++;
        continue;
      }
      if (spec.noRun?.includes(full)) return -1;
      if (spec.shellFlag?.includes(full)) fx.shell = true;
      if (spec.long?.includes(full)) {
        if (eq > 0) value(full, a.slice(eq + 1));
        else {
          value(full, t[j + 1]);
          j++;
        }
      } else if (spec.optLong?.includes(full)) value(full, eq > 0 ? a.slice(eq + 1) : '');
      j++;
      continue;
    }
    // a short group
    let took = 1;
    for (let k = 1; k < a.length; k++) {
      const c = a[k]!;
      const opt = `-${c}`;
      if (spec.noRun?.includes(opt)) return -1;
      if (spec.shellFlag?.includes(opt)) fx.shell = true;
      if (spec.short?.includes(c)) {
        if (k + 1 < a.length) value(opt, a.slice(k + 1));
        else {
          value(opt, t[j + 1]);
          took = 2;
        }
        break;
      }
      if (spec.optShort?.includes(c)) {
        value(opt, a.slice(k + 1));
        break;
      }
      if (spec.flags !== undefined && spec.flags.includes(c)) continue;
      if (spec.freeform) break;
      fx.why ??= `${name} option ${opt} is not one this check knows`;
    }
    j += took;
  }
  return j;
}
