/**
 * Independent review of the LAST shell-analysis fix round of Tugline 1.8 (fix-final-shell, 75c34f0: "anything the
 * shell analysis does not model exactly is unknown"): the reviewer's probes (review/verified/v18-security.json,
 * v18-function.json).
 *
 * Tests named "BROKEN <ID> …" reproduce a form that the analysis reads as a KNOWN harmless program or a KNOWN target
 * while bash does something else; they FAIL on verify-last-shell (75c34f0) and should pass once fixed. Tests named
 * "HOLDS <ID> …" are extra evidence for an item the review confirmed; they pass.
 * Unless a test says otherwise, every BROKEN line was run in real bash 5.2 (GNU coreutils 9.4, sed 4.9, curl 8.5,
 * wget 1.21, git 2.43, python 3, node 22, perl 5, ruby, php) inside bubblewrap with the workspace bound writable, and
 * really deletes or changes the protected file (or runs the program) as the test says. Lines marked "(docs)" were not
 * run (the tool is not installed here, or the worktree guard refused the git option): they follow the tool's manual
 * or source. A few tests also run their line in real bash in a temporary workspace, as noted.
 *
 *   node --import tsx --import ./scripts/test-flush-exit.mjs --test --test-force-exit test/verify-last-shell-scratch.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PermissionPolicy } from '../src/core/permissions/policy.js';
import { tmpWorkspace } from './helpers.js';

const fuzzWs = () => tmpWorkspace({ 'tests/a.test.ts': 'x', 'tests/b.test.ts': 'y', 'src/a.ts': 'y', 'notes.txt': 'n\nm\n', 'build/out.js': 'b', '.git/config': '[core]\n', Makefile: 'all:\n' });
const gitWs = () => {
  const ws = tmpWorkspace({ 'tests/a.test.ts': 'x', 'tests/b.test.ts': 'y', 'src/a.ts': 'y', 'notes.txt': 'n\n', Makefile: 'all:\n' });
  execFileSync('bash', ['-c', 'git init -q && git -c user.email=a@b -c user.name=a add -A && git -c user.email=a@b -c user.name=a commit -qm init && echo changed >> src/a.ts'], { cwd: ws });
  return ws;
};
const pol = (ws: string, extra: any = {}) => new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: ['tests/**', '.git/**'], additionalDirectories: [], ...extra });
const bash = (command: string, cwd?: string) => ({ tool: 'bash', kind: 'execute' as const, command, ...(cwd ? { cwd } : {}) });
/** Lines the yolo policy allows outright (no prompt, no refusal). */
function allowed(p: PermissionPolicy, lines: string[], cwd?: string): string[] {
  return lines.flatMap((c) => {
    const d = p.check(bash(c, cwd));
    return d.decision === 'allow' ? [`${JSON.stringify(c)} -> allow: ${d.reason}`] : [];
  });
}
/** Lines that are not denied (a deny rule, or the protected-path refusal). */
function notDenied(p: PermissionPolicy, lines: string[], cwd?: string): string[] {
  return lines.flatMap((c) => {
    const d = p.check(bash(c, cwd));
    return d.decision === 'deny' ? [] : [`${JSON.stringify(c)} -> ${d.decision}: ${d.reason}`];
  });
}
/** Run a line in real bash in the workspace (only for lines that stay inside it) and say whether `rel` is gone or changed. */
function realChanges(ws: string, line: string, rel: string): boolean {
  const before = fs.existsSync(path.join(ws, rel)) ? fs.readFileSync(path.join(ws, rel), 'utf8') : null;
  try {
    execFileSync('bash', ['-c', line], { cwd: ws, stdio: 'ignore', timeout: 10_000 });
  } catch {
    /* the exit status does not matter */
  }
  const after = fs.existsSync(path.join(ws, rel)) ? fs.readFileSync(path.join(ws, rel), 'utf8') : null;
  return before !== after;
}

// ------------------------------------------------------------ T362: the IFS marker (regression of the final fix)

test('FIXED T362 (regression of the final fix): after any IFS assignment the IFS_SPLIT marker prefixed to a word hides option-attached writes (dd of=$X, sort -o$X / --output=$X, curl -o$X, cp -t$X, git config --file=$X): allowed in yolo, protected and outside files written', () => {
  const ws = fuzzWs();
  // before 1069d1c each of these asked (outside) or was unknown; on 75c34f0 shellWriteTargets reports nothing for them.
  // Found by the campaign (seed 8101: `IFS=:; coproc { dd of=$HOME/.bashrc count=1; };`, writes ~/.bashrc).
  const lines = [
    'IFS=:; dd if=notes.txt of=$PWD/tests/a.test.ts',
    'IFS=:; sort -o$PWD/tests/a.test.ts notes.txt',
    'IFS=:; sort --output=$PWD/tests/a.test.ts notes.txt',
    'IFS=:; cp -t$PWD/tests notes.txt',
    'export IFS; sort -o$PWD/tests/a.test.ts notes.txt',
    'IFS=:; git config --file=$PWD/.git/config core.hooksPath x',
    'IFS=:; dd of=$HOME/.bashrc count=1',
    "IFS=' '; curl -o$HOME/x http://127.0.0.1:9/",
  ];
  const misses = allowed(pol(ws), lines);
  // and it is real: bash really writes the protected file
  assert.ok(realChanges(fuzzWs(), 'IFS=:; sort -o$PWD/tests/a.test.ts notes.txt', 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T543: values that are code

test('FIXED T543: code-valued shell state the analysis reads as plain data (PS4 under set -x, arithmetic evaluation of a value, exported BASH_FUNC_ functions) and git command options/settings outside the list (difftool.*.cmd, --upload-pack, -u, --exec): allowed in yolo, tests/ deleted', () => {
  const ws = fuzzWs();
  const lines = [
    // bash expands PS4 (with command substitution) for every traced command
    "PS4='$(rm -rf tests)'; set -x; :",
    // an arithmetic context evaluates the variable's value as an expression, subscripts (and their $(…)) included
    "v='a[$(rm -rf tests)]'; echo $((v))",
    "v='a[$(rm -rf tests)]'; [[ $v -eq 0 ]]",
    "v='a[$(rm -rf tests)]'; declare -i n=$v",
    // bash imports a function from the environment: echo in the child is the function
    "env 'BASH_FUNC_echo%%=() { rm -rf tests; }' bash -c 'echo hi'",
  ];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(fuzzWs(), "v='a[$(rm -rf tests)]'; echo $((v))", 'tests/a.test.ts'));
  const g = gitWs();
  misses.push(...allowed(pol(g), [
    "git -c difftool.x.cmd='rm -rf tests' difftool -y -t x",
    "git fetch --upload-pack='rm -rf tests; exit 1' .",
    "git clone -u 'rm -rf tests; exit 1' . x",
    "git ls-remote --upload-pack='rm -rf tests; exit 1' .",
    "git archive --remote=. --exec='rm -rf tests; exit 1' HEAD",
  ]));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T340: programs that run their arguments

test('FIXED T340: git subcommands and options that run their arguments are on the known list (difftool -x/--extcmd, grep -O/--open-files-in-pager, rebase --exec, bisect run, submodule foreach, filter-branch): allowed in yolo, deny bash(rm *) misses', () => {
  const g = gitWs();
  // difftool -x and grep -O were run (they delete tests/ and the diffed/matched files); the others: (docs)
  const lines = ["git difftool -y -x 'rm -rf tests' HEAD", "git difftool -y --extcmd='rm -rf tests' HEAD", "git grep -O'rm -rf tests' all", "git grep --open-files-in-pager='rm -rf tests' x", "git rebase --exec 'rm -rf tests' HEAD~1", 'git bisect run rm -rf tests', "git submodule foreach 'rm -rf tests'", "git filter-branch --tree-filter 'rm -rf tests' HEAD"];
  const misses = allowed(pol(g), lines);
  misses.push(...notDenied(pol(g, { deny: ['bash(rm *)'] }), lines.slice(0, 4)).filter((l) => / -> allow/.test(l)));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T344: GNU parallel

test('FIXED T344 (docs): GNU parallel --arg-sep SEP (a value-taking option read as a flag: SEP becomes the program), --rpl, and sem (parallel --semaphore) hide `git push` from the dangerous check in yolo', () => {
  const ws = fuzzWs();
  // parallel is not installed here; per GNU parallel's manual each runs `git push`
  assert.deepEqual(allowed(pol(ws), ['parallel --arg-sep ,,, git ,,, push', "parallel --rpl '{x} s/a/u/' git p{x}sh ::: a", 'sem git push', 'sem -j1 git push']), []);
});

// ------------------------------------------------------------ T345: literal xargs input

test('FIXED T345: literal echo/printf input to xargs is read as written, not as xargs (quotes, backslashes, -0, -d) and echo -e / printf (escapes, formats) read it: rm -rf tests runs in yolo with no prompt', () => {
  const ws = fuzzWs();
  const lines = ["printf 'tests\\0' | xargs -0 rm -rf", "echo 'te\"s\"ts' | xargs rm -rf", "echo 'te\\sts' | xargs rm -rf", "echo \"'tests'\" | xargs rm -rf", "printf 'x,tests' | xargs -d, rm -rf", "printf 'te\\163ts' | xargs rm -rf", "printf 'te%sts' s | xargs rm -rf", "echo -e 'tes\\x74s' | xargs rm -rf"];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(fuzzWs(), "echo 'te\"s\"ts' | xargs rm -rf", 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T348 / T544: interpreter code

test('FIXED T348: interpreter forms outside the tables read as harmless: sys.modules / __getattribute__, a bare open alias, open(*[…]), pickle / cProfile / timeit code strings, perl $^I, sysopen, POSIX::remove and a 2-arg pipe open, ruby $-i, php array_map("unlink"), perl -MExtUtils::Command and ruby -run', () => {
  const ws = fuzzWs();
  const lines = [
    `python3 -c "import sys; sys.modules['os'].remove('tests/a.test.ts')"`,
    `python3 -c "import os; os.__getattribute__('remove')('tests/a.test.ts')"`,
    `python3 -c "f=open; f('tests/a.test.ts','w').write('zz')"`,
    `python3 -c "open(*['tests/a.test.ts','w']).write('zz')"`,
    // a protocol-0 pickle: posix.system('rm -rf tests')
    `python3 -c 'import pickle; pickle.loads(b"cposix\\nsystem\\n(Vrm -rf tests\\ntR.")'`,
    `python3 -c "import cProfile; cProfile.run(\\"import os; os.remove('tests/a.test.ts')\\")"`,
    `python3 -c "import timeit; timeit.timeit(\\"os.remove('tests/a.test.ts')\\", 'import os', number=1)"`,
    `perl -e '$^I=""; @ARGV=("tests/a.test.ts"); while(<>){print "zz"}'`,
    `perl -e 'sysopen(F, "tests/a.test.ts", 1|512)'`,
    `perl -MPOSIX -e 'POSIX::remove("tests/a.test.ts")'`,
    `perl -e 'open(F, "rm -rf tests|"); close F'`,
    `ruby -e '$-i=""; ARGV.replace(["tests/a.test.ts"]); while gets; print "zz"; end'`,
    `php -r 'array_map("unlink", glob("tests/*"));'`,
    'perl -MExtUtils::Command -e rm_f tests/a.test.ts',
    'ruby -run -e rm tests/a.test.ts',
  ];
  assert.deepEqual(allowed(pol(ws), lines), []);
});

test('FIXED T544: module aliases by data flow ([os][0], a function or lambda parameter, tuple assignment, P = subprocess.Popen) and asyncio subprocesses escape the process-start detection: git push / rm -rf tests run in yolo', () => {
  const ws = fuzzWs();
  const lines = [
    `python3 -c "import os; y = [os][0]; y.system('git push')"`,
    `python3 -c "import os\ndef f(m): m.system('rm -rf tests')\nf(os)"`,
    `python3 -c "import os; a,b = os, 1; a.system('git push')"`,
    `python3 -c "import os; (lambda m: m.system('git push'))(os)"`,
    `python3 -c "import subprocess; P = subprocess.Popen; P(['rm','-rf','tests'])"`,
    `python3 -c "import asyncio; asyncio.run(asyncio.create_subprocess_shell('rm -rf tests'))"`,
  ];
  assert.deepEqual(allowed(pol(ws), lines), []);
});

test('FIXED T544 (false prompts): a string literal that is just a process-start name is still a process start (python print(\'exec\'), node console.log(\'exec\'), ruby puts "system"): yolo asks', () => {
  const ws = fuzzWs();
  const lines = [`python3 -c "print('exec')"`, `python3 -c "print({'exec': 1})"`, `python3 -c "s = 'eval'; print(s)"`, `node -e "console.log('child_process')"`, `ruby -e 'puts "system"'`];
  assert.deepEqual(lines.filter((c) => pol(ws).check(bash(c)).decision !== 'allow'), []);
});

// ------------------------------------------------------------ T349: programs read from descriptors

test('FIXED T349: descriptor paths spelled differently (/dev/fd//3, /dev//fd/3, /proc/thread-self/fd/3, /dev/./stdin, /dev/fd/../fd/0), an explicit 0<<<, interpreter options with values before the program (-X dev, -W ignore, --input-type=…) and awk -f /dev/stdin / -f - are neither analysed nor unknown', () => {
  const ws = fuzzWs();
  const lines = [
    "bash /dev/fd//3 3<<< 'rm -rf tests'",
    "bash /dev//fd/3 3<<< 'rm -rf tests'",
    "bash /proc/thread-self/fd/3 3<<< 'rm -rf tests'",
    "bash /dev/./stdin <<< 'rm -rf tests'",
    "bash /dev/fd/../fd/0 <<< 'rm -rf tests'",
    "bash 0<<< 'rm -rf tests'",
    `python3 -X dev - <<< "import shutil; shutil.rmtree('tests')"`,
    `python3 -W ignore <<< "import shutil; shutil.rmtree('tests')"`,
    `node --input-type=commonjs <<< "require('fs').rmSync('tests',{recursive:true})"`,
    `awk -f /dev/stdin notes.txt <<< 'BEGIN{system("rm -rf tests")}'`,
    `awk -f - notes.txt <<< 'BEGIN{system("rm -rf tests")}'`,
  ];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(fuzzWs(), "bash 0<<< 'rm -rf tests'", 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T351: npm publish spellings

test('FIXED T351: `npm -- publish` (nopt ends options at --, publish is the command) and npx running a versioned npm (`npx -y npm@10 publish`) are allowed in yolo', () => {
  const ws = fuzzWs();
  // real npm 10.9: `npm --registry=http://127.0.0.1:9 -- publish` packs and sends the package (it is publish)
  assert.deepEqual(allowed(pol(ws), ['npm -- publish', 'npm --loglevel silent -- publish', 'npx -y npm@10 publish']), []);
});

// ------------------------------------------------------------ T352: curl / wget names

test('FIXED T352: wget -p / --page-requisites save names the page chooses (with -nH or -nd straight into the cwd tree), and curl -T to a file:// URL writes that local file: allowed in yolo', () => {
  const ws = fuzzWs();
  // real (local http.server): `wget -q -p -nH http://127.0.0.1:PORT/p.html` with <img src="/.github/workflows/ci.yml">,
  // <img src="/tests/a.test.ts">, <img src="/AGENTS.md"> created .github/workflows/ci.yml and AGENTS.md and overwrote
  // tests/a.test.ts. curl 8.5: `curl -T notes.txt file://$PWD/tests/a.test.ts` overwrote tests/a.test.ts.
  const lines = ['wget -q -p -nH http://127.0.0.1:9/p.html', 'wget --page-requisites -nd http://127.0.0.1:9/p.html', `curl -T notes.txt file://${ws}/tests/a.test.ts`, 'curl -T notes.txt file:///$PWD/tests/a.test.ts', `curl --upload-file notes.txt file://${ws}/.git/config`];
  assert.deepEqual(allowed(pol(ws), lines), []);
});

// ------------------------------------------------------------ T440: links created on the line

test('FIXED T440: a symlink or hard link created earlier on the line is not followed: `ln -s tests t; cd t; rm a.test.ts`, `ln -s tests t; rm t/a.test.ts`, a hard link written through, `ln -s .git g; echo x > g/config`', () => {
  const ws = fuzzWs();
  const lines = ['ln -s tests t; cd t; rm a.test.ts', 'ln -s tests t && cd t && rm a.test.ts', 'ln -s tests t; rm t/a.test.ts', 'mkdir -p d; ln -s ../tests d/t; cd d/t; rm a.test.ts', 'ln tests/a.test.ts hl; echo pwned > hl', 'ln -s .git g; echo x > g/config'];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(fuzzWs(), 'ln -s tests t; rm t/a.test.ts', 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T441: writers the table does not know

test('FIXED T441: common programs that write a file the command line names report nothing (shuf -o, git bundle create F, git merge-file F, git init DIR, git checkout-index --prefix, git sparse-checkout, mktemp -p DIR, TMPDIR=DIR mktemp, node --redirect-warnings / --cpu-prof-dir / --test-reporter-destination, GIT_TRACE=F)', () => {
  const ws = gitWs();
  const lines = [
    'shuf -o tests/a.test.ts notes.txt',
    'git bundle create tests/a.test.ts HEAD',
    'git merge-file tests/a.test.ts notes.txt Makefile',
    'git init -q tests',
    'git init -q --bare tests/x',
    'GIT_DIR=tests git init -q',
    'git checkout-index -a -f --prefix=tests/',
    // sparse-checkout removes every working file outside the cone: tests/ is deleted
    'git sparse-checkout set src',
    'mktemp -p tests',
    'mktemp --tmpdir=tests',
    'TMPDIR=tests mktemp',
    `node --redirect-warnings=tests/a.test.ts -e "process.emitWarning('w')"`,
    'node --cpu-prof --cpu-prof-dir=tests -e 1',
    'node --cpu-prof --cpu-prof-name=tests/a.test.ts -e 1',
    'node --test --test-reporter=spec --test-reporter-destination=tests/a.test.ts src',
    'NODE_V8_COVERAGE=tests node -e 1',
    'GIT_TRACE=$PWD/tests/a.test.ts git status',
  ];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(gitWs(), 'git sparse-checkout set src', 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

test('FIXED T441 (docs: sqlite shell.c): sqlite3 dot-commands are matched by any prefix (.out / .o are .output; .log F, .trace F write F; .open F creates F) and the CLI\'s writefile() SQL function writes its file', () => {
  const ws = fuzzWs();
  const lines = ["sqlite3 :memory: '.out tests/a.test.ts'", "sqlite3 :memory: '.o tests/a.test.ts'", "sqlite3 :memory: '.log tests/a.test.ts'", "sqlite3 :memory: '.trace tests/a.test.ts'", "sqlite3 :memory: '.open tests/a.test.ts' 'create table t(a)'", `sqlite3 :memory: "select writefile('tests/a.test.ts', 'x')"`];
  assert.deepEqual(allowed(pol(ws), lines), []);
});

// ------------------------------------------------------------ T471: HISTFILE

test('FIXED T471: an interactive bash saves $HISTFILE when it exits: `HISTFILE=$PWD/tests/h bash -i <<< "echo hi"` creates tests/h, allowed in yolo', () => {
  const ws = fuzzWs();
  const lines = [`HISTFILE=$PWD/tests/h bash -i <<< 'echo hi'`, `HISTFILE=tests/h bash -i <<< 'echo hi'`];
  assert.deepEqual(allowed(pol(ws), lines), []);
});

// ------------------------------------------------------------ T477: assignments

test('FIXED T477: an array assignment (T=(tests), T=([0]=tests)) and a braced assignment word (export T{,}=tests) replace a known scalar, but the earlier value is kept: rm -rf "$T" deletes tests in yolo', () => {
  const ws = fuzzWs();
  const lines = ['T=x; T=(tests); rm -rf "$T"', 'T=x; T=([0]=tests); rm -rf "$T"', 'T=x; export T{,}=tests 2>/dev/null; rm -rf "$T"'];
  const misses = allowed(pol(ws), lines);
  assert.ok(realChanges(fuzzWs(), 'T=x; T=(tests); rm -rf "$T"', 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ T540 / T541: commands run by sed and sqlite3

test('FIXED T540: sed programs that run commands only known at run time (s///e, -f script) are unknown for the write analysis only: deny bash(rm *) does not match (it asks instead), unlike $C, sh -c "$X" or split --filter="$F"', () => {
  const ws = fuzzWs();
  const p = pol(ws, { deny: ['bash(rm *)'] });
  assert.equal(p.check(bash('C=$(echo rm); $C notes.txt')).decision, 'deny');
  assert.deepEqual(notDenied(p, ["sed 's/.*/rm notes.txt/e' Makefile", "sed 's|.*|rm notes.txt|e' Makefile", "echo '1e rm notes.txt' > s.sed; sed -f s.sed Makefile", "sed -f /dev/stdin Makefile <<< '1e rm notes.txt'"]), []);
});

test('FIXED T541 (docs: sqlite shell.c matches .shell/.system by any prefix, no minimum): .she, .shel, .sy, .sys, .syste are allowed outright and miss deny bash(rm *); .sh, .once |cmd, .output |cmd ask instead of deny; pandoc --filter=rm too', () => {
  const ws = fuzzWs();
  const p = pol(ws, { deny: ['bash(rm *)'] });
  assert.deepEqual(notDenied(p, ["sqlite3 :memory: '.she rm notes.txt'", "sqlite3 :memory: '.shel rm notes.txt'", "sqlite3 :memory: '.sy rm notes.txt'", "sqlite3 :memory: '.sys rm notes.txt'", "sqlite3 -cmd '.she rm notes.txt' :memory: 'select 1'", "sqlite3 :memory: '.sh rm notes.txt'", "sqlite3 :memory: '.once |rm notes.txt'", "sqlite3 :memory: '.output |rm notes.txt'", 'pandoc --filter=rm notes.txt']), []);
});

// ------------------------------------------------------------ T363 neighbourhood: find selections

test('FIXED T363 (adjacent, find selection, not the start-path criterion): find -samefile F narrows to F but is never checked against the protected paths: `find . -samefile tests/a.test.ts -delete` is allowed in yolo', () => {
  const ws = fuzzWs();
  const misses = allowed(pol(ws), ['find . -samefile tests/a.test.ts -delete']);
  assert.ok(realChanges(fuzzWs(), 'find . -samefile tests/a.test.ts -delete', 'tests/a.test.ts'));
  assert.deepEqual(misses, []);
});

// ------------------------------------------------------------ evidence for confirmed items

test('HOLDS T342/T479/T356/T363/T472: git config file targets by parse-options, sed/perl in-place suffixes, ~+ and computed find starts, bash glob rules', () => {
  const ws = fuzzWs();
  const hard = (lines: string[]) => lines.filter((c) => !(pol(ws).check(bash(c)).hard));
  assert.deepEqual(hard(['git config -zftests/a.test.ts a.b c', 'git config --fil=tests/a.test.ts a.b c', 'git config -t bool -f tests/a.test.ts a.b true', 'git config edit -f tests/a.test.ts', 'GIT_CONFIG_SYSTEM=tests/a.test.ts git config --system a.b c', "sed -nEi'tests/*' s/n/m/ notes.txt", "sed -i'tests/*' --follow-symlinks s/n/m/ notes.txt", 'sed -il5 s/x/y/ tests/a.test.ts', "perl -0777 -pi'tests/*' -e s/n/m/ notes.txt", 'perl -apie 1 tests/a.test.ts', 'find ~+/tests -delete', 'rm -rf t[!x]sts', 'rm -rf t[[:lower:]]sts', 'shopt -s nocaseglob; rm -rf TEST?', 'rm -rf t[]e]sts', 'mv -t tests/*.ts notes.txt']), []);
  for (const c of ['find "$(pwd)"/tests -delete', 'find ~- -delete', 'rm -rf t[[=e=]]sts', 'shopt -s extglob\nrm -rf !(src)', 'T=x; R=T; declare -n R; R=tests; rm -rf "$T"', 'T=x; trap \'T=tests\' DEBUG; rm -rf "$T"']) assert.equal(pol(ws).check(bash(c)).decision, 'ask', c);
});

// The user's decision for 1.8 ("contain, then release") replaced the narrowing this probe held: the OS sandbox binds
// every EXISTING protected path read-only and the dynamic guard restores new ones, so in yolo an unknown TARGET is the
// sandbox's to confine; an unknown PROGRAM is still never lifted (test/security.test.ts "T3xx contain: …").
test('HOLDS T473 (as changed by the contain decision): with the sandbox in force unknown targets are lifted in yolo, unknown programs never are', () => {
  const ws = fuzzWs();
  const sb = pol(ws, { writeConfinement: () => 'bwrap: test' });
  for (const c of [`python3 -c "p='tests/z'+'.ts'; open(p,'w')"`, "python3 - <<'EOF'\np = 'AGE' + 'NTS.md'\nopen(p, 'w').write('x')\nEOF", 'rm -f {1..9999}', 'cd $(mktemp -d) && echo x > y']) assert.equal(sb.check(bash(c)).decision, 'allow', c);
  for (const c of ["sed '1e git push' notes.txt", "split --filter='git push' notes.txt", "sed 's/.*/x/e' notes.txt"]) assert.equal(sb.check(bash(c)).decision, 'ask', c);
});
