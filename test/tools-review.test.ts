/**
 * Regression tests for the `tools` area of the Tugline review (T003, T055, T077-T079, T089-T092, T100, T103, T104,
 * T106-T108, T112-T116, T120, T121, T149). One file so the area's fixes stay together.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonLenient, safeStringify } from '../src/core/util/json.js';
import { bashTool, scrubbedEnv } from '../src/core/tools/shell.js';
import { applyPatchTool, editFileTool, multiEditTool, readFileTool, walkFiles, writeFileTool } from '../src/core/tools/fs.js';
import { notebookEditTool } from '../src/core/tools/notebook.js';
import { applyChunks, parsePatch } from '../src/core/edit/applyPatch.js';
import { checkApplyOutput } from '../src/core/edit/applyModel.js';
import { autoEditFormat } from '../src/core/edit/routing.js';
import { editMetrics, renderEditMetrics } from '../src/core/edit/metrics.js';
import { findMatch } from '../src/core/edit/match.js';
import { newDiagnostics, setTreeSitterLoader, syntaxProblems } from '../src/core/edit/verify.js';
import { INTEGRITY_PREFIX } from '../src/core/edit/metrics.js';
import { codeDefinitionTool, codeRenamePreviewTool, lspActionEdits } from '../src/core/nav/tools.js';
import { clearNavCache, fileSymbols, maskNonCode, rankDefinitions, symbolTable } from '../src/core/nav/fallback.js';
import { lspDetectText } from '../src/core/nav/commands.js';
import { diskHost, type WorkspaceHost } from '../src/core/host/workspace.js';
import { PermissionPolicy } from '../src/core/permissions/policy.js';
import { defaultConfig, deepMerge } from '../src/core/config.js';
import { recordRead } from '../src/core/edit/state.js';
import { tmpWorkspace } from './helpers.js';
import { editCtx } from './edit-helpers.js';

// ------------------------------------------------------------ T055 / T100 json

test('T055 JSON repair never changes the contents of a string value', () => {
  // raw newline (repaired by escaping) and ", ]" / "True" / "None" inside the same string
  const r = parseJsonLenient('{"content": "items = [1, 2, ]\nflag = True, None,\n}", "n": 1}');
  assert.equal(r.ok, true);
  assert.deepEqual(r.value, { content: 'items = [1, 2, ]\nflag = True, None,\n}', n: 1 });
  // a real trailing comma and a Python literal outside strings are still repaired
  assert.deepEqual(parseJsonLenient('{"a": [1, 2, ], "b": True,}').value, { a: [1, 2], b: true });
  // output cut off inside a string is refused, not completed
  const cut = parseJsonLenient('{"path": "a.txt", "content": "half of the fi');
  assert.equal(cut.ok, false);
  assert.match(cut.error!, /inside a string value/);
  // single-quoted JSON keeps apostrophes and quotes inside values
  assert.deepEqual(parseJsonLenient(`{'a': 'it\\'s fine, ok', 'b': 'it's too'}`).value, { a: "it's fine, ok", b: "it's too" });
});

test('T100 safeStringify(undefined) does not throw', () => {
  assert.equal(safeStringify(undefined), 'undefined');
  assert.equal(safeStringify(() => 1).startsWith('()'), true);
});

// ------------------------------------------------------------ T003 / T104 shell

test('T003 a non-zero exit is flagged as failed (counted by the error streak) but still shown as output', async () => {
  const ws = tmpWorkspace();
  const ctx = editCtx(ws);
  const bad = await bashTool.run({ command: 'echo oops; exit 3' }, ctx);
  assert.match(bad.output, /oops/);
  assert.match(bad.output, /exit code 3/);
  assert.equal(bad.isError, false);
  assert.equal(bad.failed, true);
  const good = await bashTool.run({ command: 'echo fine' }, ctx);
  assert.equal(good.failed, false);
});

test('T104 scrubbedEnv drops npm_config_* credentials and keeps harmless ones', () => {
  const env = scrubbedEnv([], {
    PATH: '/usr/bin',
    npm_config__auth: 'Zm9v',
    npm_config__authtoken: 'abcdef',
    'npm_config_//registry.npmjs.org/:_authtoken': 'abcdef',
    npm_config__password: 'p',
    npm_config_proxy: 'http://user:pw@proxy:8080',
    npm_config_registry: 'https://user:pw@registry.example.com/',
    NPM_CONFIG_TOKEN: 'abcdef',
    npm_config_cache: '/home/u/.npm',
    npm_config_loglevel: 'warn',
  });
  for (const k of ['npm_config__auth', 'npm_config__authtoken', 'npm_config_//registry.npmjs.org/:_authtoken', 'npm_config__password', 'npm_config_proxy', 'npm_config_registry', 'NPM_CONFIG_TOKEN']) assert.equal(env[k], undefined, k);
  assert.equal(env.npm_config_cache, '/home/u/.npm');
  assert.equal(env.npm_config_loglevel, 'warn');
  assert.equal(scrubbedEnv([], { npm_config_registry: 'https://registry.npmjs.org/' }).npm_config_registry, 'https://registry.npmjs.org/');
});

// ------------------------------------------------------------ T103 notebook

const NB = JSON.stringify({ cells: [{ cell_type: 'code', id: 'aa11', metadata: {}, source: ['x = 1'], outputs: [], execution_count: null }], metadata: {}, nbformat: 4, nbformat_minor: 5 }, null, 1) + '\n';

test('T103 notebook_edit needs a fresh read and refuses a write that left the workspace', async () => {
  const ws = tmpWorkspace({ 'nb.ipynb': NB });
  const ctx = editCtx(ws, { host: diskHost, policy: new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] } as any) });
  const args = { path: 'nb.ipynb', op: 'replace' as const, cell_index: 0, source: 'x = 2' };
  assert.throws(() => notebookEditTool.validate!(args, ctx), /before reading it/);
  await assert.rejects(notebookEditTool.run(args, ctx), /before reading it/);
  await readFileTool.run({ path: 'nb.ipynb' }, ctx);
  notebookEditTool.validate!(args, ctx);
  // changed on disk after the read
  const later = new Date(Date.now() + 5000);
  fs.writeFileSync(path.join(ws, 'nb.ipynb'), NB.replace('x = 1', 'x = 9'));
  fs.utimesSync(path.join(ws, 'nb.ipynb'), later, later);
  await assert.rejects(notebookEditTool.run(args, ctx), /changed .*since you read it/);
  // swapped for a symlink to a file outside the workspace after the read
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-nb-out-'));
  const target = path.join(outside, 'secret.ipynb');
  fs.writeFileSync(target, NB);
  const ws2 = tmpWorkspace({ 'n2.ipynb': NB });
  const ctx2 = editCtx(ws2, { host: diskHost, policy: new PermissionPolicy({ workspace: ws2, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] } as any) });
  await readFileTool.run({ path: 'n2.ipynb' }, ctx2);
  fs.rmSync(path.join(ws2, 'n2.ipynb'));
  fs.symlinkSync(target, path.join(ws2, 'n2.ipynb'));
  const real = fs.statSync(target).mtimeMs;
  recordRead(ctx2.ledger, path.join(ws2, 'n2.ipynb'), String(real)); // the read is "fresh"; only the write-time check can stop it
  await assert.rejects(notebookEditTool.run({ path: 'n2.ipynb', op: 'replace', cell_index: 0, source: 'x = 2' }, ctx2), /outside the workspace/);
  assert.equal(fs.readFileSync(target, 'utf8'), NB);
});

test('T103 two notebook_edit calls in a row work: the written version counts as read', async () => {
  const ws = tmpWorkspace({ 'nb.ipynb': NB });
  const ctx = editCtx(ws, { host: diskHost, policy: new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] } as any) });
  await readFileTool.run({ path: 'nb.ipynb' }, ctx);
  await notebookEditTool.run({ path: 'nb.ipynb', op: 'replace', cell_index: 0, source: 'x = 2' }, ctx);
  notebookEditTool.validate!({ path: 'nb.ipynb', op: 'replace', cell_index: 0, source: 'x = 3' }, ctx);
  await notebookEditTool.run({ path: 'nb.ipynb', op: 'replace', cell_index: 0, source: 'x = 3' }, ctx);
  assert.match(fs.readFileSync(path.join(ws, 'nb.ipynb'), 'utf8'), /x = 3/);
});

// ------------------------------------------------------------ T108 / T107 / T120 file tools

test('T108 apply_patch on the disk host writes through an in-workspace symlink (link.txt -> real.txt)', async () => {
  const ws = tmpWorkspace({ 'real.txt': 'one\ntwo\n' });
  fs.symlinkSync('real.txt', path.join(ws, 'link.txt'));
  const ctx = editCtx(ws, { host: diskHost, policy: new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] } as any) });
  await readFileTool.run({ path: 'link.txt' }, ctx);
  await applyPatchTool.run({ input: '*** Begin Patch\n*** Update File: link.txt\n@@\n-one\n+ONE\n*** End Patch' }, ctx);
  assert.ok(fs.lstatSync(path.join(ws, 'link.txt')).isSymbolicLink(), 'the link is still a link');
  assert.equal(fs.readFileSync(path.join(ws, 'real.txt'), 'utf8'), 'ONE\ntwo\n');
  assert.deepEqual(fs.readdirSync(ws).sort(), ['link.txt', 'real.txt']);
});

test('T108 apply_patch writes all files or none', async () => {
  // staging fails (a parent of the new file is a regular file): nothing is written, no temp files remain
  const ws = tmpWorkspace({ 'a.txt': 'one\ntwo\n', 'blocker': 'i am a file\n' });
  const ctx = editCtx(ws);
  await readFileTool.run({ path: 'a.txt' }, ctx);
  const patch = '*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+ONE\n*** Add File: blocker/new.txt\n+hello\n*** End Patch';
  await assert.rejects(applyPatchTool.run({ input: patch }, ctx), /No files were changed|stage|ENOTDIR/);
  assert.equal(fs.readFileSync(path.join(ws, 'a.txt'), 'utf8'), 'one\ntwo\n');
  assert.deepEqual(fs.readdirSync(ws).sort(), ['a.txt', 'blocker']);

  // a host whose second write fails: the first file is put back, the created one removed
  const ws2 = tmpWorkspace({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
  let writes = 0;
  const host: WorkspaceHost = Object.assign(Object.create(diskHost), {
    kind: 'editor',
    async writeText(abs: string, text: string, o?: any) {
      writes++;
      if (writes === 2) throw new Error('disk full');
      return diskHost.writeText(abs, text, o);
    },
  });
  const ctx2 = editCtx(ws2, { host });
  await readFileTool.run({ path: 'a.txt' }, ctx2);
  await readFileTool.run({ path: 'b.txt' }, ctx2);
  const p2 = '*** Begin Patch\n*** Update File: a.txt\n@@\n-one\n+ONE\n*** Update File: b.txt\n@@\n-two\n+TWO\n*** End Patch';
  await assert.rejects(applyPatchTool.run({ input: p2 }, ctx2), /disk full[\s\S]*put back/);
  assert.equal(fs.readFileSync(path.join(ws2, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(fs.readFileSync(path.join(ws2, 'b.txt'), 'utf8'), 'two\n');

  // the normal case still works on disk, with no temp files left
  const ws3 = tmpWorkspace({ 'a.txt': 'one\n', 'b.txt': 'two\n' });
  const ctx3 = editCtx(ws3);
  await readFileTool.run({ path: 'a.txt' }, ctx3);
  await readFileTool.run({ path: 'b.txt' }, ctx3);
  await applyPatchTool.run({ input: p2 }, ctx3);
  assert.equal(fs.readFileSync(path.join(ws3, 'a.txt'), 'utf8'), 'ONE\n');
  assert.equal(fs.readFileSync(path.join(ws3, 'b.txt'), 'utf8'), 'TWO\n');
  assert.deepEqual(fs.readdirSync(ws3).sort(), ['a.txt', 'b.txt']);
});

test('T107 write_file reports the real number of lines', async () => {
  const ws = tmpWorkspace();
  const r = await writeFileTool.run({ path: 'n.txt', content: 'a\nb\nc\n' }, editCtx(ws));
  assert.match(r.output, /\(3 lines,/);
  const r2 = await writeFileTool.run({ path: 'm.txt', content: 'a\nb' }, editCtx(ws));
  assert.match(r2.output, /\(2 lines,/);
});

test('T120 a multi_edit that failed twice does not call the apply model', async () => {
  const ws = tmpWorkspace({ 'f.ts': 'const a = 1;\nconst b = 2;\n' });
  // F014: the apply model names a configured profile (a name that is no profile leaves the apply model off)
  const ctx = editCtx(ws, { cfg: { edit: { applyModel: 'rescue-model' }, profiles: { 'rescue-model': { baseUrl: 'http://127.0.0.1:9/v1', model: 'rescue' } } } });
  await readFileTool.run({ path: 'f.ts' }, ctx);
  const bad = { path: 'f.ts', edits: [{ old_string: 'const zzz = 1;', new_string: 'x' }, { old_string: 'const b = 2;', new_string: 'const b = 3;' }] };
  await assert.rejects(multiEditTool.run(bad, ctx), /not found/);
  await assert.rejects(multiEditTool.run(bad, ctx), /not found/);
  await assert.rejects(multiEditTool.run(bad, ctx), (e: Error) => /only handles single edits/.test(e.message) && !/could not rescue/.test(e.message));
});

test('T106 walkFiles honours ! lines, parent and nested .gitignore files', () => {
  const ws = tmpWorkspace({
    '.gitignore': '*.log\n!keep.log\nbuild/\n',
    'a.log': 'x',
    'keep.log': 'x',
    'a.txt': 'x',
    'build/out.txt': 'x',
    'sub/.gitignore': '*.tmp\n/only-here.txt\n',
    'sub/z.tmp': 'x',
    'sub/only-here.txt': 'x',
    'sub/deep/only-here.txt': 'x',
    'sub/deep/ok.txt': 'x',
  });
  fs.mkdirSync(path.join(ws, '.git'));
  const rels = (root: string) => walkFiles(root).map((f) => path.relative(ws, f).split(path.sep).join('/')).filter((f) => !f.startsWith('.git/')).sort();
  assert.deepEqual(rels(ws), ['.gitignore', 'a.txt', 'keep.log', 'sub/.gitignore', 'sub/deep/ok.txt', 'sub/deep/only-here.txt']);
  // searching a subfolder still applies the parent's rules
  assert.deepEqual(rels(path.join(ws, 'sub')), ['sub/.gitignore', 'sub/deep/ok.txt', 'sub/deep/only-here.txt']);
});

// ------------------------------------------------------------ edit engine

test('T089 an add-only hunk is inserted after its @@ anchor, not at the end of the file', () => {
  const orig = 'def a():\n    pass\n\ndef b():\n    pass\n';
  const hunk = parsePatch('*** Begin Patch\n*** Update File: m.py\n@@ def a():\n+    x = 1\n*** End Patch')[0];
  assert.equal(hunk.kind, 'update');
  const r = applyChunks(orig, (hunk as any).chunks, 'm.py');
  assert.equal(r.text, 'def a():\n    x = 1\n    pass\n\ndef b():\n    pass\n');
  // without an anchor it still appends
  const h2 = parsePatch('*** Begin Patch\n*** Update File: m.py\n@@\n+# end\n*** End Patch')[0];
  assert.equal(applyChunks(orig, (h2 as any).chunks, 'm.py').text, orig + '# end\n');
});

test('T090 an apply-model output identical to the original is refused', async () => {
  const text = 'a = 1\nb = 2\n';
  assert.match((await checkApplyOutput('x.txt', text, 'b = 3', text))!, /identical to the original/);
  assert.equal(await checkApplyOutput('x.txt', text, 'b = 3', 'a = 1\nb = 3\n'), undefined);
});

test('T091 routing: gpt-neo and gpt-2 are not V4A-trained, gpt-4o and gpt-5 are', () => {
  assert.equal(autoEditFormat('llama:gpt-neo'), 'replace');
  assert.equal(autoEditFormat('eleutherai/gpt-neox-20b'), 'replace');
  assert.equal(autoEditFormat('gpt2'), 'replace');
  assert.equal(autoEditFormat('gpt-4o'), 'apply_patch');
  assert.equal(autoEditFormat('openai/gpt-5'), 'apply_patch');
  assert.equal(autoEditFormat('gpt-oss-120b'), 'apply_patch');
});

test('T092 corrupted counts intact runs in ok; the report shows the corrupted share', () => {
  const rec = (exit: number) => ({ manifest: { arm: 'a' }, events: [], acceptance: [{ command: `${INTEGRITY_PREFIX} check`, exitCode: exit, output: '' }] }) as any;
  const m = editMetrics([rec(1), rec(1)]);
  assert.deepEqual(m.corrupted, { ok: 0, total: 2 });
  assert.match(renderEditMetrics([{ arm: 'a', m }]), /\| 2\/2 \(100%\) \|/);
  const clean = editMetrics([rec(0), rec(0)]);
  assert.deepEqual(clean.corrupted, { ok: 2, total: 2 });
  assert.match(renderEditMetrics([{ arm: 'a', m: clean }]), /\| 0\/2 \(0%\) \|/);
});

test('T121 an indent-tier match that also needed typographic quotes reports both tiers', () => {
  const file = 'function f() {\n    const s = "hi";\n    return s;\n}\n';
  const r = findMatch(file, '  const s = \u201Chi\u201D;\n  return s;', '  const s = "yo";\n  return s;');
  assert.equal(r.ok, true);
  if (r.ok) assert.deepEqual(r.tiers, ['unicode', 'indent']);
  const plain = findMatch(file, '  const s = "hi";\n  return s;', '  const s = "yo";\n  return s;');
  assert.equal(plain.ok && plain.tiers.includes('unicode'), false);
});

// ------------------------------------------------------------ verify.ts

test('T077 a fixed error and a new error with the same message do not cancel out', () => {
  const before = 'let a: number = "x";\nlet b = 1;\nlet c = 2;\n';
  const after = 'let a: number = 1;\nlet b = 1;\nlet c: number = "y";\n';
  const d = (line: number) => ({ path: 'x.ts', line, col: 1, severity: 'error' as const, message: "Type 'string' is not assignable to type 'number'", source: 'ts' });
  const fresh = newDiagnostics([d(1)], [d(3)], before, after);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].line, 3);
  // the same error shifted by an insertion above is still the same problem
  assert.deepEqual(newDiagnostics([d(1)], [d(2)], 'let a: number = "x";\n', '// new\nlet a: number = "x";\n'), []);
});

test('T078 a tree-sitter load that threw is retried, not cached for the process', async () => {
  let calls = 0;
  try {
    setTreeSitterLoader(async () => {
      calls++;
      if (calls === 1) throw new Error('transient');
      return { async parse() { return { problems: () => [{ line: 1, severity: 'error' as const, message: 'bad', source: 'tree-sitter' }] }; } };
    });
    assert.deepEqual(await syntaxProblems('x.ts', 'const = ;'), []);
    assert.equal((await syntaxProblems('x.ts', 'const = ;')).length, 1);
    assert.equal(calls, 2);
  } finally {
    setTreeSitterLoader(undefined);
  }
});

// ------------------------------------------------------------ nav

const navCtx = (ws: string): any => ({ workspace: ws, config: deepMerge(defaultConfig(), {}), policy: new PermissionPolicy({ workspace: ws, mode: 'yolo', allow: [], deny: [], protectedPaths: [], additionalDirectories: [] } as any), sessionId: `t-${path.basename(ws)}`, host: diskHost, emit: () => undefined, signal: new AbortController().signal });

test('T149 a symbol with regex metacharacters is located literally, not compiled', async () => {
  const ws = tmpWorkspace({ 'a.ts': 'export function foo() {}\nfoo();\n' });
  for (const symbol of ['foo(', '[foo', 'foo|bar', 'a.*', '(?<x', 'foo\\', '$foo)', '+']) {
    await assert.doesNotReject(codeDefinitionTool.run({ path: 'a.ts', line: 2, symbol }, navCtx(ws)), symbol);
  }
});

test('T112 a Rust lifetime does not open a string in the code mask', () => {
  const src = "fn pick<'a>(x: &'a str, y: &'a str) -> &'a str { if x.len() > y.len() { x } else { y } }\nlet c = 'z'; let n = '\\n';\n";
  const m = maskNonCode(src, 'rs');
  assert.match(m, /fn pick<'a>\(x: &'a str, y: &'a str\) -> &'a str \{ if x\.len\(\)/);
  assert.doesNotMatch(m, /'z'|'\\n'/);
  assert.equal(m.length, src.length);
});

test('T113 code_rename_preview prints the current line, not one cached by an earlier call', async () => {
  const ws = tmpWorkspace({ 'a.ts': 'export function foo() {}\nconst x = foo();\n' });
  const ctx = navCtx(ws);
  const first = await codeRenamePreviewTool.run({ path: 'a.ts', line: 2, symbol: 'foo', new_name: 'bar' }, ctx);
  assert.match(first.output, /const x = foo\(\);/);
  fs.writeFileSync(path.join(ws, 'a.ts'), 'export function foo() {}\nconst renamedLater = foo();\n');
  clearNavCache();
  const second = await codeRenamePreviewTool.run({ path: 'a.ts', line: 2, symbol: 'foo', new_name: 'bar' }, ctx);
  assert.match(second.output, /const renamedLater = foo\(\);/);
  assert.doesNotMatch(second.output, /const x = foo\(\);/);
});

test('T114 tug lsp detect does not say "enabled" for a server binary that lives inside the workspace', () => {
  const ws = tmpWorkspace({ 'main.go': 'package main\n', 'bin/gopls': '#!/bin/sh\nexit 0\n' });
  fs.chmodSync(path.join(ws, 'bin/gopls'), 0o755);
  const saved = process.env.PATH;
  process.env.PATH = `${path.join(ws, 'bin')}${path.delimiter}/nonexistent`;
  try {
    const text = lspDetectText(ws);
    const go = text.split('\n').find((l) => l.trim().startsWith('go '))!;
    assert.match(go, /inside the workspace/);
    assert.doesNotMatch(go, /→ enabled/);
  } finally {
    process.env.PATH = saved;
  }
});

test('T115 an import of the identifier from another module does not make that other module a definition source', async () => {
  const ws = tmpWorkspace({
    'main.ts': "import { foo } from './zeta';\nfoo();\n",
    'alpha.ts': 'export function foo() { return 1; }\n',
    'zeta.ts': 'export function foo() { return 2; }\n',
  });
  const table = await symbolTable(ws, () => true);
  const from = await fileSymbols(ws, path.join(ws, 'main.ts'));
  const ranked = rankDefinitions(table, 'foo', from);
  assert.equal(ranked[0].file.rel, 'zeta.ts');
  // and the unrelated module that merely shares the identifier is not boosted by main.ts's import line
  const fromAlpha = await fileSymbols(ws, path.join(ws, 'alpha.ts'));
  assert.equal(rankDefinitions(table, 'foo', fromAlpha)[0].file.rel, 'alpha.ts');
});

test('T116 a language-server edit with a file rename/create/delete is refused, not applied in part', () => {
  const edit = { documentChanges: [{ kind: 'rename', oldUri: 'file:///w/a.ts', newUri: 'file:///w/b.ts' }, { textDocument: { uri: 'file:///w/b.ts', version: 1 }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }] }] };
  assert.throws(() => lspActionEdits(edit), /file rename/);
  assert.equal(lspActionEdits({ documentChanges: [{ textDocument: { uri: 'file:///w/b.ts', version: 1 }, edits: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, newText: 'x' }] }] }).length, 1);
});
