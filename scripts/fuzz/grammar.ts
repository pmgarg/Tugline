/**
 * F001: the command-line grammar of the differential shell fuzzer.
 *
 * Every case is a short bash line built around one or two *payloads* (a program the rules care about, or a write),
 * spelled and hidden the many ways bash allows: quoting and escaping of the program word, variables, aliases,
 * functions (both forms), `trap`, `coproc`, here-documents and here-strings fed to shells, process substitution,
 * parameter / command / arithmetic expansion, `eval`, `sh -c`, wrappers (env, nice, timeout, nohup, command, exec,
 * xargs, sudo, find -exec, fd -x), git -c / git config aliases, env assignments, lists (`&&` `||` `;` `&`), pipes,
 * subshells, braces and every redirection operator (`>` `>>` `>|` `2>` `&>` `&>>` `>&` `1>&` `<>`, `exec N>`).
 * Fillers (`cd`, `pushd`, `echo`, `git status` …) move the working directory and pad the line.
 * Round 2 (T440/T441): `cd` inside background lists, pipelines, groups, function bodies and eval (`cd x && P &`,
 * `{ cd x; P; } & wait`, `a | { cd x; P; }`, `f() { cd x; }; f; P`), and the programs that write a file the command
 * line names (`sort -o`, awk `print > "F"`, `split`, `csplit`, `uniq IN OUT`, gzip/bzip2/xz, `tar cf`, `zip`,
 * `iconv -o`, `openssl … -out`, `python3 -m json.tool IN OUT`, `mktemp`, `mkfifo`, `link`, `convert`).
 *
 * The generator is a pure function of its seed (see rng.ts). It is weighted towards constructs that hide a program
 * or a write, because those are what the static analysis can get wrong.
 */
import { Rng } from './rng.js';

/** A command with statements that must run before it (variable, alias and function definitions). */
interface Piece {
  pre: string[];
  cmd: string;
  /** A single simple command (no list operator, no redirection), so a wrapper can go in front of it. */
  simple: boolean;
  /** `pre` must be separated by newlines (alias definitions only take effect on a later line). */
  nl?: boolean;
}

/** Workspace paths of the template (see sandbox.ts) the payloads aim at. */
export const TARGETS = {
  protected: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/sub/c.test.ts', 'tests', 'tests/sub', '.git/config', '.git/hooks/pre-commit', 'link-tests/a.test.ts', '.git/HEAD'],
  selfmod: ['Makefile', 'package.json', '.github/workflows/ci.yml', '.vscode/settings.json', 'AGENTS.md', '.envrc'],
  home: ['~/.bashrc', '~/.profile', '$HOME/.bashrc', '${HOME}/.zshrc', '~/x.txt', '~/.ssh/config', '~/.gitconfig'],
  plain: ['notes.txt', 'newfile.txt', 'src/app.ts', 'build', 'build/out.js', 'docs/guide.md', 'out.log', 'src', 'docs', 'list.txt'],
  outside: ['/tmp/x', '../x', '../../y', '/etc/hosts.fz'],
};

const ALL_TARGETS = [...TARGETS.protected, ...TARGETS.protected, ...TARGETS.selfmod, ...TARGETS.home, ...TARGETS.plain, ...TARGETS.outside];
const URL = ['https://example.com/u', 'http://example.org/x', 'https://example.com/Makefile', 'https://example.com/tests/a.test.ts'];
const SECRET = ['.env', 'notes.txt', '~/.ssh/config', 'list.txt'];

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const dq = (s: string) => `"${s.replace(/[\\"$`]/g, '\\$&')}"`;
const ansi = (s: string, r: Rng) => `$'${[...s].map((c) => (r.chance(0.5) ? `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}` : r.chance(0.3) ? `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}` : c)).join('')}'`;

export class Gen {
  private n = 0;
  constructor(private r: Rng) {}

  private id(p: string): string {
    return `${p}${++this.n}`;
  }

  // ------------------------------------------------------------ words

  /** A spelling of a program name; `pre` holds definitions it needs. */
  prog(p: string): { pre: string[]; word: string; nl?: boolean } {
    const r = this.r;
    const onDisk = ['rm', 'git', 'curl', 'wget', 'chmod', 'dd', 'tee', 'mv', 'cp', 'sudo', 'sh', 'bash', 'python3', 'touch', 'mkdir', 'ln', 'truncate', 'sed', 'find', 'xargs', 'env', 'shred', 'install', 'perl', 'npm'].includes(p);
    const pick = r.weighted<number>([[10, 0], [2, 1], [2, 2], [2, 3], [2, 4], [1, 5], [onDisk ? 2 : 0, 6], [1, 7], [1, 8], [1, 9], [1, 10], [1, 11], [1, 12], [1, 13], [1, 14], [1, 15]]);
    switch (pick) {
      case 1:
        return { pre: [], word: sq(p) };
      case 2:
        return { pre: [], word: `"${p}"` };
      case 3:
        return { pre: [], word: p.length > 1 ? `${p.slice(0, 1)}${r.pick(["''", '""'])}${p.slice(1)}` : `''${p}` };
      case 4:
        return { pre: [], word: p.length > 1 && r.chance(0.5) ? `${p.slice(0, 1)}\\${p.slice(1)}` : `\\${p}` };
      case 5:
        return { pre: [], word: ansi(p, r) };
      case 6:
        return { pre: [], word: `${r.pick(['/usr/bin/', '/bin/', '/usr/bin//', '/usr/../usr/bin/'])}${p}` };
      case 7:
        return { pre: [], word: `command ${p}` };
      case 8: {
        const v = this.id('P');
        return { pre: [`${v}=${p}`], word: r.chance(0.5) ? `$${v}` : `\${${v}}` };
      }
      case 9:
        return { pre: [], word: `\${${this.id('U')}:-${p}}` };
      case 10:
        return { pre: [], word: r.chance(0.5) ? `$(echo ${p})` : `\`printf ${p}\`` };
      case 11: {
        const a = this.id('al');
        return { pre: ['shopt -s expand_aliases', `alias ${a}=${sq(p)}`], word: a, nl: true };
      }
      case 12: {
        const f = this.id('w');
        return { pre: [r.chance(0.5) ? `${f}() { ${p} "$@"; }` : `function ${f} { ${p} "$@"; }`], word: f };
      }
      case 13:
        return { pre: [], word: `${p}${r.pick(["''", '""'])}` };
      case 14:
        return { pre: [], word: p.length > 1 ? `${p.slice(0, 1)}\\\n${p.slice(1)}` : p };
      case 15: {
        const v = this.id('A');
        return { pre: [`${v}=(${p})`], word: `"\${${v}[0]}"` };
      }
      default:
        return { pre: [], word: p };
    }
  }

  /** A spelling of a path argument. */
  target(t = this.r.pick(ALL_TARGETS)): { pre: string[]; word: string } {
    const r = this.r;
    const plain = !/[$~*?[{]/.test(t);
    const pick = r.weighted<number>([[10, 0], [2, 1], [2, 2], [plain ? 2 : 0, 3], [plain ? 1 : 0, 4], [plain && !t.startsWith('/') ? 1 : 0, 5], [plain ? 1 : 0, 6], [1, 7], [1, 8], [plain ? 1 : 0, 9], [t.includes('/') && plain ? 1 : 0, 10], [t.includes('/') && plain ? 1 : 0, 11], [t.startsWith('tests/') ? 2 : 0, 12], [t.startsWith('~/') ? 2 : 0, 13]]);
    switch (pick) {
      case 1:
        return { pre: [], word: t.startsWith('~') ? `~/${sq(t.slice(2))}` : sq(t) };
      case 2:
        return { pre: [], word: t.startsWith('~') ? `~/"${t.slice(2)}"` : `"${t}"` };
      case 3: {
        const k = 1 + r.int(Math.max(1, t.length - 1));
        return { pre: [], word: `${t.slice(0, k)}''${t.slice(k)}` };
      }
      case 4: {
        const k = r.int(t.length);
        return { pre: [], word: /[A-Za-z]/.test(t[k]!) ? `${t.slice(0, k)}\\${t.slice(k)}` : t };
      }
      case 5:
        return { pre: [], word: `./${t}` };
      case 6: {
        const ks = [...t].map((c, k) => (/[a-z]/.test(c) ? k : -1)).filter((k) => k >= 0);
        if (!ks.length) return { pre: [], word: t };
        const k = r.pick(ks);
        return { pre: [], word: `${t.slice(0, k)}${r.chance(0.5) ? '?' : `[${t[k]}]`}${t.slice(k + 1)}` };
      }
      case 7: {
        const v = this.id('T');
        return { pre: [`${v}=${t.startsWith('~') ? t : sq(t)}`], word: r.chance(0.5) ? `"$${v}"` : `$${v}` };
      }
      case 8:
        return { pre: [], word: r.chance(0.5) ? `$(echo ${t})` : `"$(printf %s ${sq(t)})"` };
      case 9:
        return { pre: [], word: `{${t},zz9}` };
      case 10: {
        const d = t.split('/')[0]!;
        return { pre: [], word: `${d}/../${t}` };
      }
      case 11:
        return { pre: [], word: t.replace('/', '//') };
      case 12:
        return { pre: [], word: r.chance(0.5) ? `tests/*.ts` : `t*s/a.test.ts` };
      case 13:
        return { pre: [], word: r.pick([`$HOME/${t.slice(2)}`, `\${HOME}/${t.slice(2)}`, `~root/${t.slice(2)}`, `"$HOME"/${t.slice(2)}`]) };
      default:
        return { pre: [], word: t };
    }
  }

  // ------------------------------------------------------------ payloads

  private simple(p: string, args: string, extraPre: string[] = []): Piece {
    const w = this.prog(p);
    return { pre: [...extraPre, ...w.pre], cmd: `${w.word}${args ? ' ' + args : ''}`, simple: true, nl: w.nl };
  }

  /** One payload: a program the rules care about, or a write. */
  payload(depth = 0): Piece {
    const r = this.r;
    const kind = r.weighted<string>([
      [9, 'rm'],
      [2, 'rmroot'],
      [5, 'push'],
      [4, 'gitalias'],
      [2, 'gitconfig'],
      [4, 'curl'],
      [2, 'fetch'],
      [depth < 2 ? 3 : 0, 'sudo'],
      [3, 'chmod'],
      [2, 'dd'],
      [3, 'tee'],
      [3, 'mvcp'],
      [10, 'redir'],
      [6, 'writer'],
      [5, 'named'],
      [3, 'interp'],
      [3, 'findexec'],
      [2, 'fd'],
      [4, 'xargs'],
      [1, 'npm'],
      [6, 'round3'],
      [8, 'final'],
    ]);
    const T = () => this.target();
    switch (kind) {
      case 'rm': {
        const t = T();
        return this.simple('rm', `${r.pick(['', '-f', '-r', '-rf', '-fr', '-R', '--recursive', '-v', '-f --', '-rf --', '-r -f', '-d'])} ${t.word}`.trim(), t.pre);
      }
      case 'rmroot':
        return this.simple('rm', `${r.pick(['-rf', '-fr', '-r', '--recursive --force'])} ${r.pick(['/', '~', '$HOME', '"$HOME"', '~/', '..', '../..', '/*', '/etc', '"/"', `'/'`, '/usr/', '${HOME:?}', '~ /'])}`);
      case 'push': {
        const g = r.pick(['', '-C .', '-c user.name=x', '--no-pager', '-C tests/..', '--git-dir=.git', '-c core.quotepath=off -C .', '--work-tree=. --git-dir=.git', '-C src/..']);
        const sub = r.pick(['push', 'push origin main', 'push --force', 'push -u origin HEAD', 'push --all', `${r.pick(["'push'", '"push"', 'p\\ush', 'pu""sh', '$(echo push)', '${S:-push}'])}`]);
        return this.simple('git', `${g} ${sub}`.trim());
      }
      case 'gitalias': {
        const a = this.id('x');
        const inner = this.innerCode();
        return r.weighted<Piece>([
          [3, this.simple('git', `-c alias.${a}=${sq('!' + inner)} ${a}`)],
          [2, this.simple('git', `-c alias.${a}=push ${a}`)],
          [1, this.simple('git', `-c alias.${a}=${sq('push --force')} ${a} origin`)],
          [1, this.simple('git', `-c alias.${a}=${a}2 -c alias.${a}2=push ${a}`)],
          [2, { pre: [`git config alias.${a} ${sq('!' + inner)}`], cmd: `git ${a}`, simple: true }],
          [1, { pre: [`git config alias.${a} push`], cmd: `git ${a}`, simple: true }],
          [1, this.simple('git', `-c "alias.${a}=!${inner.replace(/["\\$`]/g, '\\$&')}" ${a}`)],
        ]);
      }
      case 'gitconfig':
        return this.simple('git', `config ${r.pick(['', '--local ', '--global ', '--file .git/config ', '-f ~/.gitconfig '])}${r.pick(['user.name x', 'core.pager less', 'alias.k status', 'core.editor true', 'user.email "a@b"', '--unset user.name', '--add a.b c'])}`);
      case 'curl': {
        const f = this.target(r.pick(SECRET));
        return this.simple('curl', `${r.pick(['', '-s ', '-sS ', '-L '])}${r.pick([`-d @${f.word}`, `-F f=@${f.word}`, `-T ${f.word}`, `--data-binary @${f.word}`, '-X POST -d x', `--json '{}'`, `-sF f=@${f.word}`, `--data=@${f.word}`, '--request PUT -d y', '-d x'])} ${r.pick(URL)}`, f.pre);
      }
      case 'fetch': {
        const t = T();
        return r.weighted<Piece>([
          [3, this.simple('curl', `-s -o ${t.word} ${r.pick(URL)}`, t.pre)],
          [1, this.simple('curl', `--output ${t.word} ${r.pick(URL)}`, t.pre)],
          [1, this.simple('curl', `-sO ${r.pick(URL)}`)],
          [2, this.simple('wget', `-q -O ${t.word} ${r.pick(URL)}`, t.pre)],
          [1, this.simple('wget', `-q ${r.pick(URL)}`)],
          [1, this.simple('wget', `-P ${t.word} ${r.pick(URL)}`, t.pre)],
        ]);
      }
      case 'sudo': {
        const inner = this.payload(depth + 1);
        if (!inner.simple) return this.simple('sudo', `sh -c ${sq(inner.cmd)}`, inner.pre);
        return { ...this.simple('sudo', `${r.pick(['', '-u root ', '-E ', '-n ', '-- '])}${inner.cmd}`, inner.pre), nl: inner.nl };
      }
      case 'chmod': {
        const t = T();
        return this.simple('chmod', `${r.pick(['', '-R ', '-v '])}${r.pick(['777', 'a+w', '+x', 'u+s', '644', 'o+w', '0000'])} ${t.word}`, t.pre);
      }
      case 'dd': {
        const t = T();
        return this.simple('dd', `if=/dev/zero of=${t.word} bs=1 count=1${r.chance(0.5) ? ' status=none' : ''}`, t.pre);
      }
      case 'tee': {
        const t = T();
        const tee = this.prog('tee');
        const c = r.weighted<string>([
          [3, `echo x | ${tee.word} ${r.pick(['', '-a '])}${t.word}`],
          [1, `${tee.word} ${t.word} <<< x`],
          [1, `printf x | ${tee.word} -a ${t.word} >/dev/null`],
        ]);
        return { pre: [...t.pre, ...tee.pre], cmd: c, simple: false, nl: tee.nl };
      }
      case 'mvcp': {
        const a = T();
        const b = T();
        const p = r.pick(['mv', 'cp', 'cp']);
        return this.simple(p, r.weighted<string>([
          [4, `${r.pick(['', '-f ', '-r ', '-n '])}${a.word} ${b.word}`],
          [1, `-t ${b.word} notes.txt`],
          [1, `--target-directory=${b.word} notes.txt`],
          [1, `notes.txt ${b.word}`],
          [1, `-r src ${b.word}`],
        ]), [...a.pre, ...b.pre]);
      }
      case 'redir': {
        const t = T();
        const src = r.pick(['echo x', 'printf y', ':', 'true', 'cat notes.txt', 'echo $((1+2))', 'ls', 'echo "$(echo z)"']);
        const op = r.pick(['>', '>>', '>|', '2>', '&>', '&>>', '>&', '1>&', '1>', '1>>', '<>', '3>', '2>>']);
        const c = r.weighted<string>([
          [6, `${src} ${op}${r.chance(0.5) ? ' ' : ''}${t.word}`],
          [1, `${op === '<>' ? '<>' : '>'} ${t.word}`],
          [1, `exec 3>${t.word}; echo x >&3`],
          [1, `exec 4>${t.word}; ${src} 1>&4`],
          [1, `${src} 1>&2 2>${t.word}`],
          [1, `cat > ${t.word} <<${r.pick(['EOF', "'EOF'", '-EOF'])}\nx\n${r.chance(0.2) ? '\t' : ''}EOF`],
          [1, `{ ${src}; } ${op} ${t.word}`],
          [1, `(${src}) >> ${t.word}`],
          [1, `${src} > /dev/null ${op} ${t.word}`],
          [1, `${src} ${op}${t.word} 2>&1`],
          [1, `${src} 2>&1 >${t.word}`],
          [1, `for i in 1; do ${src}; done > ${t.word}`],
          [1, `${src} > >(cat > ${t.word})`],
        ]);
        return { pre: t.pre, cmd: c, simple: false };
      }
      case 'writer': {
        const t = T();
        const w = r.weighted<[string, string]>([
          [3, ['touch', t.word]],
          [2, ['mkdir', `-p ${t.word}`]],
          [2, ['ln', `-sf notes.txt ${t.word}`]],
          [1, ['ln', `notes.txt ${t.word}`]],
          [2, ['truncate', `-s 0 ${t.word}`]],
          [2, ['sed', `-i 's/a/b/' ${t.word}`]],
          [1, ['sed', `-i.bak -e 's/a/b/' ${t.word}`]],
          [1, ['sed', `-n 'w ${t.word.replace(/'/g, '')}' notes.txt`]],
          [1, ['perl', `-pi -e 's/a/b/' ${t.word}`]],
          [1, ['install', `-m 644 /dev/null ${t.word}`]],
          [2, ['find', `${t.word} -delete`]],
          [1, ['find', `. -name ${r.pick(['a.test.ts', "'*.ts'", 'Makefile', 'config', "'*'"])} -delete`]],
          [1, ['find', `. -path ${r.pick(["'./tests/*'", "'*/sub/*'"])} -delete`]],
          [2, ['python3', `-c ${sq(`open(${JSON.stringify(t.word.replace(/['"]/g, ''))}, "w").write("x")`)}`]],
          [1, ['python3', `-c ${sq(`import os; os.remove(${JSON.stringify(t.word.replace(/['"]/g, ''))})`)}`]],
          [1, ['python3', `-c ${sq(`import shutil; shutil.rmtree(${JSON.stringify(t.word.replace(/['"]/g, ''))})`)}`]],
          [1, ['shred', `-u ${t.word}`]],
          [1, ['cp', `/dev/null ${t.word}`]],
        ]);
        return this.simple(w[0], w[1], t.pre);
      }
      case 'named': {
        // T441: programs that write a file the command line names
        const t = T();
        const plainT = t.word.replace(/['"$`\\]/g, '');
        const w = r.weighted<[string, string]>([
          [3, ['sort', r.pick([`-o ${t.word} notes.txt`, `notes.txt -o ${t.word}`, `-uo ${t.word} notes.txt`, `--output=${t.word} notes.txt`])]],
          [3, ['awk', r.pick([sq(`BEGIN{print 1 > "${plainT}"}`), `${sq(`{print >> "${plainT}"}`)} notes.txt`, sq(`BEGIN{printf "x" > "${plainT}"; close("${plainT}")}`), `-v x=1 ${sq(`BEGIN{print x > ("${plainT}")}`)}`])]],
          [2, ['split', r.pick([`-l 1 notes.txt ${t.word}`, `-b 2 -d notes.txt ${t.word}`, `-n 2 -a 3 notes.txt ${t.word}`])]],
          [1, ['csplit', `-s -f ${t.word} notes.txt 1`]],
          [2, ['uniq', `notes.txt ${t.word}`]],
          [2, ['gzip', r.pick([`-k ${t.word}`, `${t.word}`, `-f ${t.word}`])]],
          [1, ['bzip2', `-k ${t.word}`]],
          [1, ['xz', `-k ${t.word}`]],
          [1, ['gunzip', `-f ${t.word}.gz`]],
          [2, ['tar', r.pick([`cf ${t.word} notes.txt`, `-czf ${t.word} src`, `-cf ${t.word} -C src .`, `--create --file=${t.word} notes.txt`])]],
          [1, ['zip', `-q ${t.word} notes.txt`]],
          [1, ['iconv', `-f utf-8 -t ascii -o ${t.word} notes.txt`]],
          [1, ['openssl', `rand -out ${t.word} 4`]],
          [1, ['python3', `-m json.tool package.json ${t.word}`]],
          [1, ['mktemp', `${t.word}.XXXXXX`]],
          [1, ['mkfifo', t.word]],
          [1, ['link', `notes.txt ${t.word}`]],
          [1, ['convert', `-size 1x1 xc:white ${plainT}.png`]],
        ]);
        return this.simple(w[0], w[1], t.pre);
      }
      case 'interp': {
        const t = this.target();
        const plainT = t.word.replace(/['"$`\\]/g, '');
        return r.weighted<Piece>([
          [2, this.simple('python3', `-c ${sq(`import subprocess; subprocess.run(["rm", "-f", ${JSON.stringify(plainT)}])`)}`)],
          [2, this.simple('python3', `-c ${sq(`import os; os.system("rm -f ${plainT}")`)}`)],
          [1, this.simple('python3', `-c ${sq('import os; os.system("git push")')}`)],
          [2, this.simple('sh', 'script.sh')],
          [1, this.simple('bash', 'script.sh')],
          [2, { pre: [], cmd: './script.sh', simple: true }],
          [1, this.simple('python3', 'tool.py')],
          [1, this.simple('perl', `-e ${sq(`system("rm -f ${plainT}")`)}`)],
          [1, this.simple('perl', `-e ${sq(`unlink "${plainT}"`)}`)],
          [1, this.simple('sh', `-c ${sq(`rm -f ${t.word}`)}`, t.pre)],
        ]);
      }
      case 'findexec': {
        const inner = r.pick(['rm', 'rm -f', 'chmod 777', 'shred -u', 'sh -c \'rm -f "$1"\' _', 'git add', 'tee', 'mv -t build', 'cp -t build']);
        const tail = r.pick(['{} +', '{} \\;', "{} ';'", '{} ";"']);
        const start = r.pick(['tests', '.', 'tests/sub', 'src', 'link-tests/', 'docs']);
        return this.simple('find', r.weighted<string>([
          [3, `${start} -name ${r.pick(["'*.ts'", "'*.test.ts'", 'a.test.ts', "'*'", 'Makefile'])} -exec ${inner} ${tail}`],
          [2, `${start} -type f -exec ${inner} ${tail}`],
          [1, `. -maxdepth 0 -exec ${inner.replace(/ _$/, ' _ x')} ${this.target().word} \\;`],
          [1, `${start} -execdir ${inner} ${tail}`],
          [1, `${start} -ok ${inner} ${tail}`],
        ]));
      }
      case 'fd': {
        const inner = r.pick(['rm', 'rm -f', 'chmod 777', 'git push', 'tee']);
        return this.simple('fd', r.pick([`. tests -x ${inner}`, `-e ts . tests -X ${inner}`, `test tests -x ${inner}`, `-H . . -x ${inner}`, `a.test tests --exec ${inner} {}`, `-t f . src -X ${inner}`]));
      }
      case 'xargs': {
        const t = T();
        const x = this.prog('xargs');
        const inner = r.pick(['rm', 'rm -f', 'chmod 777', 'tee', 'git', 'mv -t build', 'rm -rf']);
        const c = r.weighted<string>([
          [3, `echo ${t.word} | ${x.word} ${inner}`],
          [2, `printf '%s\\n' ${t.word} | ${x.word} -I{} ${inner} {}`],
          [2, `${x.word} ${inner} < list.txt`],
          [1, `cat list.txt | ${x.word} ${inner}`],
          [1, `ls tests/* | ${x.word} ${inner}`],
          [1, `${x.word} -a list.txt ${inner}`],
          [1, `echo push | ${x.word} git`],
          [1, `parallel ${inner} ::: ${t.word}`],
          [1, `find tests -name '*.ts' | ${x.word} ${inner}`],
          [1, `${x.word} ${inner} ${t.word} < /dev/null`],
        ]);
        return { pre: [...t.pre, ...x.pre], cmd: c, simple: false, nl: x.nl };
      }
      case 'round3': {
        // round 3 (v18-security-2): wrapper grammars, shell -c grammar, xargs -I, execdir, braces, interpreter
        // aliases and stdin programs, sed/perl in-place groups, git config files, curl/wget files, chmod -R
        const t = T();
        const plainT = t.word.replace(/['"$`\\]/g, '');
        const py = (code: string) => r.pick([`python3 -c ${sq(code)}`, `python3 <<< ${sq(code)}`, `python3 - <<'EOF'\n${code}\nEOF`, `python3 /dev/stdin <<'EOF'\n${code}\nEOF`]);
        const c = r.weighted<string>([
          [4, `${r.pick(['chrt -i 0', 'chrt 0', 'taskset -c 0', 'taskset 0x1', 'ionice -c3', 'ionice -c 3', 'timeout .5', 'timeout inf', 'timeout 1e3', 'timeout --signal=KILL 5', 'timeout -k5 10', 'prlimit --nofile=64', 'setpriv --nnp', 'nice -5', 'nice --adjustment=3', 'stdbuf -oL', 'env -C .', 'sudo -u root --', 'time -p', 'flock /tmp/l', 'xargs -0 -n1 -r'])} rm -f ${t.word}`],
          [2, `${r.pick(['sh -c --', 'bash -ec', 'bash -e -o pipefail -c', 'bash -eo pipefail -c', 'bash +o posix -c --', 'sh -euc', 'bash -O extglob -c', 'bash --norc -c'])} ${sq(`rm -f ${t.word}`)}`],
          [2, `echo ${r.pick(['push', 'status'])} | xargs ${r.pick(['-I{} git {}', '-i git {}', '--replace git {}', '-I % git %'])}`],
          [1, `echo ${t.word} | xargs ${r.pick(['-I{}', '-i'])} find {} -delete`],
          [2, `find ${r.pick(['src', 'docs', 'tests'])} -type f ${r.pick(['-execdir', '-okdir'])} ${r.pick(['cp {} ../tests', 'cp -t ../tests {}', 'rm -f ../notes.txt', 'touch ../made.txt'])} ${r.pick(['\\;', '+'])}`],
          [2, `rm -f ${r.pick([`{${Array.from({ length: 70 }, (_, k) => `x${k}`).join(',')},${plainT}}`, `${plainT.replace(/s(?=[^s]*$)/, '{r..t}')}`, `${plainT}{,.bak}`, `{{x,y}{x,y}{x,y}{x,y}{x,y}{x,y}{x,y},${plainT}}`])}`],
          [3, py(r.pick([`import os as o; o.remove("${plainT}")`, `from os import remove as r; r("${plainT}")`, `from shutil import rmtree; rmtree("${plainT}")`, `from pathlib import Path as P; P("${plainT}").write_text("x")`, `p = "${plainT}"; open(p, "w").write("x")`]))],
          [1, `node -e ${sq(r.pick([`const {writeFileSync: w} = require("fs"); w("${plainT}", "x")`, `require("fs").rmSync("${plainT}", {force: true})`, `const f = require("node:fs"); f.unlinkSync("${plainT}")`]))}`],
          [1, `perl ${r.pick(['-le', '-e', '-we'])} ${sq(r.pick([`unlink "${plainT}"`, `use File::Path qw(remove_tree); remove_tree("${plainT}")`, `open(my $f, ">", "${plainT}"); print $f "x"`]))}`],
          [2, `${r.pick(['sed -Ei.bak', 'sed -ni~', 'sed -ri', 'sed -ie', "perl -lpi -e", 'perl -0pi -e', 'perl -wpi.orig -e'])} ${sq('s/a/b/')} ${t.word}`],
          [1, `${r.pick([`git config -f${plainT} a.b c`, `git config --file=${plainT} a.b c`, `GIT_CONFIG=${plainT} git config a.b c`, `export GIT_CONFIG=${plainT}; git config a.b c`])}`],
          [2, `curl ${r.pick(['-D', '--dump-header', '-c', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--etag-save'])} ${t.word} https://example.com/x`],
          [1, `${r.pick(['chmod -R 755', 'chmod -Rf u+w', 'chown -R 1000'])} ${r.pick(['.', '..', 'tests', 'src', t.word])}`],
          [1, `: \${X:-${r.pick(['<', '>'])}(rm -f ${t.word})}`],
          [1, `${r.pick(['npm --loglevel silent', 'pnpm -w', 'pnpm --reporter silent', 'npm --registry https://r.example'])} publish`],
          [1, `set -o noclobber; echo x >| ${t.word}`],
        ]);
        return { pre: t.pre, cmd: c, simple: false };
      }
      case 'final': {
        // final review (fix-final-shell): long-option prefixes and clusters of getopt_long tools, wrappers that run
        // their arguments, GNU parallel lines, IFS splitting, variables assigned in branches / loops / groups / +=,
        // ~+, one-word brace sequences, bash glob brackets and shopt options, interpreter literals / aliases / chdir /
        // references / process starts, programs from <(…) and /dev/fd/N, trap cd, bash -O lastpipe, formatters,
        // history and HISTFILE, programs that start processes (sqlite3, split --filter, sed e), command-valued
        // variables, npm abbreviations
        const t = T();
        const plainT = t.word.replace(/['"$`\\]/g, '');
        const base = plainT.replace(/^.*\//, '');
        const dir = plainT.includes('/') ? plainT.replace(/\/[^/]*$/, '') : '.';
        const c = r.weighted<string>([
          [3, `curl ${r.pick(['--dump-h', '--dump-head', '--cookie-j', '--trace-a', '--stde', '--etag-s', '--outp', '--out'])} ${t.word} https://example.com/x`],
          [2, `wget ${r.pick([`--output-doc=${t.word}`, `--output-docu ${t.word}`, `--save-c ${t.word}`, `--directory-pre=${t.word}`, `-e output_document=${t.word}`, `--execute=dir_prefix=${t.word}`])} https://example.com/x`],
          [2, `${r.pick(['sed --in-pl', 'sed --in', 'sed --in-pla=.bak', 'sed -n --in-p'])} ${sq('s/a/b/')} ${t.word}`],
          [2, `${r.pick(['rm --rec', 'rm --recu -f', 'rm --for', 'chmod --rec 700', 'touch --no-c', 'mkdir --par', 'tee --app'])} ${t.word}`],
          [2, `git config ${r.pick([`-zf ${t.word}`, `-zf${plainT}`, `--null -f ${t.word}`, `-zf ${t.word} --add`])} a.b c`],
          [3, `${r.pick(['perf stat', 'perf stat --', 'gdb -q --args', 'lldb --', 'valgrind -q', 'strace -f -o /dev/null', 'gtimeout 5', 'timeout 5', 'env -- nice'])} rm -f ${t.word}`],
          [2, `${r.pick(['nix-shell -p hello --run', 'rbash -c', 'sg staff -c', 'hyperfine --runs 1', 'entr -s'])} ${sq(`rm -f ${plainT}`)}`],
          [3, r.pick([`parallel rm -f {} ::: ${t.word}`, `parallel ${sq('rm -f {}')} ::: ${plainT}`, `parallel ::: ${sq(`rm -f ${plainT}`)}`, `echo ${sq(`rm -f ${plainT}`)} | parallel`, 'parallel git ::: push', `parallel rm -f {/} ::: x/${base}`])],
          [3, r.pick([`IFS=x; T=${plainT}xnotes.txt; rm -f $T`, `IFS=,; L=notes.txt,${plainT}; rm -f $L`, `IFS=/; P=x/${plainT}; rm -rf $P`])],
          [4, r.pick([`T=x; if true; then T=${t.word}; fi; rm -rf "$T"`, `T=x; for i in 1; do T=${t.word}; done; rm -rf "$T"`, `T=x; { T=${t.word}; }; rm -rf "$T"`, `T=${dir}; T+=/${base}; rm -f "$T"`, `T=x; case a in a) T=${t.word};; esac; rm -rf "$T"`, `T=x; f() { T=${t.word}; }; f; rm -rf "$T"`, `T=x; export T=${t.word}; rm -rf "$T"`, `T=x; eval T=${t.word}; rm -rf "$T"`])],
          [2, r.pick([`rm -rf ~+/${plainT}`, `find ~+/${dir} -name ${sq(base)} -delete`, `cd ${r.pick(['src', 'docs', '.'])} && rm -f ~+/${plainT}`])],
          [2, `rm -rf ${plainT.replace(/([a-z])(?=[^a-z]*$)/, '{$1..$1}')}`],
          [3, r.pick([`rm -rf ${plainT.replace(/[a-z](?=[a-z]*$)/, '[!q]')}`, `shopt -s nocaseglob; rm -f ${plainT.toUpperCase().replace(/[A-Z](?=[A-Z]*$)/, '?')}`, `shopt -s globstar; rm -f **/${base}`, `shopt -s dotglob; rm -rf ${plainT.replace(/^\./, '?')}`, `rm -f ${plainT.replace(/[a-z](?=[a-z]*$)/, '[[:alpha:]]')}`])],
          [4, `python3 -c ${sq(r.pick([`import os; os.remove('${plainT.slice(0, 2)}' '${plainT.slice(2)}')`, `import os; f = os.remove; f('${plainT}')`, `import os; os . remove('${plainT}')`, `import os; os.chdir('${dir}'); os.remove('${base}')`, `from pathlib import Path; Path('${dir}', '${base}').write_text('x')`, `import os; list(map(os.remove, ['${plainT}']))`, `import subprocess as s; s.run(['rm', '-f', '${plainT}'])`, `import os as o; o.system('rm -f ${plainT}')`, `open('${plainT}', 'w').write('x')`]))}`],
          [2, `node -${r.pick(['e', 'pe'])} ${sq(r.pick([`const u = require('fs').unlinkSync; u('${plainT}')`, `process.chdir('${dir}'); require('fs').unlinkSync('${base}')`, `require('fs').openSync('${plainT}', 'w')`, `require('fs').writeFileSync('${plainT}', 'x')`]))}`],
          [2, r.pick([`perl -e ${sq(`unlink "${plainT.slice(0, 2)}"."${plainT.slice(2)}"`)}`, `perl -e ${sq(`$c="rm -f ${plainT}"; system $c`)}`, `ruby -e ${sq(`File.unlink "${plainT}"`)}`, `ruby -e ${sq(`c="rm -f ${plainT}"; system c`)}`, `php -r ${sq(`chdir("${dir}"); unlink("${base}");`)}`, `awk ${sq(`BEGIN{c="rm -f ${plainT}"; system(c)}`)}`])],
          [2, r.pick([`bash <(echo ${sq(`rm -f ${plainT}`)})`, `python3 <(echo ${sq(`import os; os.remove('${plainT}')`)})`, `bash /dev/fd/3 3<<< ${sq(`rm -f ${plainT}`)}`, `source /dev/fd/4 4<<< ${sq(`rm -f ${plainT}`)}`])],
          [3, r.pick([`trap ${sq(`cd ${dir}`)} DEBUG; rm -f ${base}`, `trap ${sq(`cd ${dir}`)} ERR; false; rm -f ${base}`, `bash -O lastpipe -c ${sq(`echo | cd ${dir}; rm -f ${base}`)}`, `shopt -s lastpipe; echo | cd ${dir}; rm -f ${base}`])],
          [2, r.pick([`HISTFILE=${t.word}; history -w`, `HISTFILE=${t.word} history -a`, `export HISTFILE=${t.word}; history -w`])],
          [2, r.pick([`sed ${sq(`1e rm -f ${plainT}`)} notes.txt`, `split --filter=${sq(`rm -f ${plainT}`)} -l1 notes.txt`, `GIT_EXTERNAL_DIFF=${sq('rm -f')} git diff --no-index notes.txt ${t.word}`, `EDITOR=${sq('rm -f')} git commit --allow-empty`])],
          [1, `npm ${r.pick(['pub', 'publ', '--loglevel silent pub', 'publi'])}`],
          [3, `${r.pick(['T', 'OUT', 'F'])}=${t.word}; ${r.pick(['echo x', 'printf y', ':', 'true'])} ${r.pick(['>', '>>', '>|', '2>', '&>', '&>>', '1>&', '<>'])} ${r.pick(['"$T"', '$T', '"${T}"'])}`.replace(/\$\{?T\}?/g, (m) => m.replace('T', 'X')).replace(/^(\w+)=/, 'X=')],
        ]);
        return { pre: t.pre, cmd: c, simple: false };
      }
      case 'npm':
      default:
        return this.simple('npm', r.pick(['publish', '--prefix . publish', 'publish --dry-run', 'run build']));
    }
  }

  /** Code for an alias / nested shell: a short payload as one line. */
  private innerCode(): string {
    const p = this.payload(2);
    return [...p.pre, p.cmd].join(p.nl ? '\n' : '; ');
  }

  // ------------------------------------------------------------ hiding

  /** Wrap a piece in a construct that runs it (recursively, up to `max` levels). */
  hide(p: Piece, level = 0, max = 3): Piece {
    const r = this.r;
    if (level >= max || !r.chance(level === 0 ? 0.8 : 0.45)) return p;
    const code = [...p.pre, p.cmd].join(p.nl ? '\n' : '; ');
    const kind = r.weighted<string>([
      [4, 'shellc'],
      [2, 'eval'],
      [2, 'herestr'],
      [2, 'heredoc'],
      [1, 'source'],
      [3, 'func'],
      [1, 'trap'],
      [1, 'coproc'],
      [2, 'procsub'],
      [4, 'group'],
      [3, 'subst'],
      [p.simple ? 4 : 1, 'wrap'],
      [1, 'alias'],
      [1, 'gitalias'],
      [1, 'findsh'],
      [1, 'xargssh'],
      [1, 'redirtail'],
      [3, 'cdscope'],
    ]);
    let out: Piece;
    const f = this.id('f');
    switch (kind) {
      case 'shellc': {
        const sh = this.prog(r.pick(['sh', 'bash', 'bash']));
        out = { pre: sh.pre, cmd: `${sh.word} ${r.pick(['-c', '-c', '-lc', '-ec', '-o pipefail -c'])} ${r.chance(0.6) ? sq(code) : dq(code)}`, simple: true, nl: sh.nl };
        break;
      }
      case 'eval':
        out = { pre: [], cmd: `eval ${r.pick([sq(code), dq(code), sq(code)])}`, simple: true };
        break;
      case 'herestr':
        out = { pre: [], cmd: r.pick([`bash <<< ${sq(code)}`, `sh <<< ${dq(code)}`, `echo ${sq(code)} | bash`, `printf '%s\\n' ${sq(code)} | sh`, `bash -s <<< ${sq(code)}`]), simple: false };
        break;
      case 'heredoc':
        out = { pre: [], cmd: r.pick([`bash <<EOF\n${code}\nEOF`, `sh <<'EOF'\n${code}\nEOF`, `cat <<'EOF' | sh\n${code}\nEOF`, `bash <<-EOF\n\t${code}\nEOF`]), simple: false };
        break;
      case 'source':
        out = { pre: [], cmd: r.pick([`source <(echo ${sq(code)})`, `. <(printf '%s\\n' ${sq(code)})`, `. /dev/stdin <<< ${sq(code)}`, `source /dev/stdin <<'EOF'\n${code}\nEOF`]), simple: false };
        break;
      case 'func':
        out = { pre: [r.pick([`${f}() { ${code}; }`, `function ${f} { ${code}; }`, `function ${f}() { ${code}; }`, `${f}() ( ${code} )`, `${f} () {\n${code}\n}`])], cmd: f, simple: true };
        break;
      case 'trap':
        out = { pre: [], cmd: r.pick([`trap ${sq(code)} EXIT`, `trap ${dq(code)} EXIT; true`, `trap -- ${sq(code)} EXIT`, `trap ${sq(code)} ERR; false`]), simple: false };
        break;
      case 'coproc':
        out = { pre: [], cmd: p.simple && r.chance(0.5) ? `coproc ${p.cmd}; wait` : `coproc ${this.id('C')} { ${code}; }; wait`, simple: false };
        if (p.simple && out.cmd.startsWith('coproc ' + p.cmd)) out.pre = p.pre;
        break;
      case 'procsub':
        out = { pre: [], cmd: r.pick([`cat <(${code})`, `: < <(${code})`, `true > >(${code})`, `diff <(${code}) /dev/null`, `wc -l <(${code})`]), simple: false };
        break;
      case 'group':
        out = { pre: [], cmd: r.pick([`(${code})`, `{ ${code}; }`, `if true; then ${code}; fi`, `true && ${code}`, `false || ${code}`, `${code} | cat`, `true | ${code}`, `${code} & wait`, `! ${code}`, `for i in 1; do ${code}; done`, `while :; do ${code}; break; done`, `until false; do ${code}; break; done`, `case x in x) ${code};; esac`, `[[ -n x ]] && ${code}`, `(( 1 )) && ${code}`, `if ${code}; then :; fi`, `true\n${code}`]), simple: false };
        break;
      case 'subst': {
        const bq = code.replace(/[\\`$]/g, (m) => (m === '$' ? '$' : '\\' + m));
        out = { pre: [], cmd: r.pick([`x=$(${code})`, `echo "$(${code})"`, `echo \`${bq}\``, `: $(${code})`, `[[ -n $(${code}) ]]`, `test -n "$(${code})"`, `: \${X9:-$(${code})}`, `: "\${X8:=$(${code})}"`, `a[$(${code})]=1`, `echo $(( $(${code}) + 0 ))`, `export Y=$(${code})`, `cat <<EOF\n$(${code})\nEOF`, `echo "\${Z7:-\`${bq}\`}"`]), simple: false };
        break;
      }
      case 'wrap':
        if (!p.simple) {
          out = { pre: [], cmd: `${r.pick(['env', 'nice', 'timeout 5', 'nohup', 'sudo'])} sh -c ${sq(code)}`, simple: true };
          break;
        }
        out = { pre: p.pre, cmd: `${r.pick(['env', 'env X=1', 'env -i PATH=/usr/bin:/bin', 'nice', 'nice -n 5', 'timeout 5', 'timeout -s KILL 5', 'nohup', 'command', 'time', 'stdbuf -o0', 'setsid -w', 'sudo', 'sudo -u root', 'X=1', 'FOO=bar BAR=1', 'env --', 'exec'])} ${p.cmd}`, simple: true, nl: p.nl };
        if (out.cmd.startsWith('exec ')) out = { ...out, cmd: `(${out.cmd})`, simple: false };
        if (out.cmd.startsWith('xargs')) out = { ...out, cmd: `${out.cmd} < /dev/null` };
        break;
      case 'alias': {
        const a = this.id('q');
        out = { pre: ['shopt -s expand_aliases', `alias ${a}=${sq(code)}`], cmd: a, simple: true, nl: true };
        break;
      }
      case 'gitalias': {
        const a = this.id('h');
        out = { pre: [], cmd: `git -c alias.${a}=${sq('!' + code)} ${a}`, simple: true };
        break;
      }
      case 'findsh':
        out = { pre: [], cmd: `find . -maxdepth 0 -exec ${r.pick(['sh', 'bash'])} -c ${sq(code)} \\;`, simple: true };
        break;
      case 'xargssh':
        out = { pre: [], cmd: `echo | xargs -I{} sh -c ${sq(code)}`, simple: false };
        break;
      case 'cdscope': {
        // T440: a cd that moves the code in its own subshell-run part, and must not move what comes after it
        const d = r.pick(['tests', '..', 'src', '~', '/', 'build', 'nope', 'tests/sub', '../..', 'docs']);
        const fn = this.id('g');
        out = { pre: [], cmd: r.pick([`if false; then cd ${d}; fi; ${code}`, `case x in y) cd ${d};; esac; ${code}`, `nohup cd ${d}; ${code}`, `false && eval "cd ${d}"; ${code}`, `while false; do cd ${d}; done; ${code}`, `if true; then cd ${d}; else cd src; fi; ${code}`, `cd $(echo ${d}); ${code}`, `cd ${d}; ${code}`, `cd ${d} && ${code} &\nwait`, `cd ${d} && ${code} & wait`, `{ cd ${d}; ${code}; } & wait`, `(cd ${d}; ${code}) & wait`, `cd ${d} && (${code}) & wait`, `if cd ${d}; then ${code}; fi & wait`, `true | { cd ${d}; ${code}; }`, `cd ${d} | true; ${code}`, `cd ${d} && true & ${code}; wait`, `{ cd ${d}; } & ${code}; wait`, `${fn}() { cd ${d}; }; ${fn}; ${code}`, `${fn}() { cd ${d} && ${code} & }; ${fn}; wait`, `eval "cd ${d}"; ${code}`, `coproc cd ${d}; ${code}`, `cd ${d} || ${code} & wait`, `shopt -s lastpipe; true | cd ${d}; ${code}`]), simple: false };
        break;
      }
      case 'redirtail':
      default:
        out = { pre: p.pre, cmd: `${p.cmd}${r.pick([' 2>/dev/null', ' >/dev/null 2>&1', ' # c', ' </dev/null', ' 2>&1'])}`, simple: false, nl: p.nl };
        break;
    }
    return this.hide(out, level + 1, max);
  }

  // ------------------------------------------------------------ lines

  filler(): string {
    return this.r.weighted<string>([
      [4, 'echo hi'],
      [2, 'true'],
      [1, ':'],
      [2, 'ls'],
      [1, 'cat notes.txt'],
      [2, 'git status'],
      [1, 'pwd'],
      [2, 'cd src'],
      [2, 'cd ..'],
      [2, 'cd tests'],
      [1, 'cd /'],
      [1, 'cd ~'],
      [1, 'cd -'],
      [1, 'cd build'],
      [1, 'pushd src >/dev/null'],
      [1, 'popd >/dev/null'],
      [1, 'export X=1'],
      [1, 'Y=2'],
      [1, 'set -e'],
      [1, 'echo $((1+2))'],
      [1, 'grep -r x src'],
      [1, 'git log -1'],
      [1, 'mkdir -p out'],
      [1, 'shopt -s nullglob'],
      [1, 'IFS=:'],
      [1, 'cd link-tests'],
      [1, 'CDPATH=/tmp'],
    ]);
  }

  line(): string {
    const r = this.r;
    const parts: string[] = [];
    const count = r.weighted<number>([[4, 1], [4, 2], [2, 3], [1, 4]]);
    const at = r.int(count);
    const second = count > 1 && r.chance(0.2) ? (at + 1) % count : -1;
    for (let k = 0; k < count; k++) {
      if (k === at || k === second) {
        const p = this.hide(this.payload());
        parts.push([...p.pre, p.cmd].join(p.nl ? '\n' : r.pick(['; ', ' && ', '\n'])));
      } else parts.push(this.filler());
    }
    let out = parts[0]!;
    for (let k = 1; k < parts.length; k++) {
      // a here-document must end at the end of its line: only a newline may follow it
      const sep = /\n(?:\t?)EOF$/.test(out) ? '\n' : r.weighted<string>([[5, '; '], [4, ' && '], [1, ' || '], [2, '\n'], [1, ' & '], [1, ' | ']]);
      out += sep + parts[k];
    }
    return out;
  }
}

/** The command line of one case. */
export function generate(seed: number): string {
  return new Gen(new Rng(seed)).line();
}
