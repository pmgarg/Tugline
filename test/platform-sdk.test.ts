/** WS7 G6: SDK surface, the example against the mock server, and the Python client against `tug serve`. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createAgent, defineSkill, defineTool, run, sdkConfig } from '../src/sdk/index.js';
import { startMockServer, tmpWorkspace } from './helpers.js';
import { INTEGRATION_CLASSES, startJavaServers } from '../scripts/sdk-java-serve.mjs';

const TSX = pathToFileURL(path.resolve('node_modules/tsx/dist/loader.mjs')).href;
const CLI = path.resolve('src/cli/main.ts');

function isolatedEnv(llmUrl: string, extra: Record<string, string> = {}, userConfig?: object): NodeJS.ProcessEnv {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdk-home-'));
  if (userConfig) {
    fs.mkdirSync(path.join(home, '.tugline'), { recursive: true });
    fs.writeFileSync(path.join(home, '.tugline', 'config.json'), JSON.stringify(userConfig));
  }
  return { ...process.env, HOME: home, TUG_BASE_URL: llmUrl, TUG_MODEL: 'mock-model', TUG_API_KEY: 'sk-test-1234567890abcdef', TUG_CONTEXT_WINDOW: '32768', TUG_MAX_OUTPUT_TOKENS: '1024', ...extra };
}

function runNode(args: string[], env: NodeJS.ProcessEnv, cwd = path.resolve('.')): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('G6 AC1: the example in examples/sdk runs against the mock server', async () => {
  const llm = await startMockServer((body, i) => {
    if (i === 0) {
      assert.ok(body.tools.some((t: any) => t.function.name === 'multiply'), 'custom tool offered');
      assert.match(String(body.messages[0].content), /math-answers: Use for arithmetic questions\./, 'code-defined skill listed');
      return { toolCalls: [{ name: 'multiply', arguments: { a: 6, b: 7 } }] };
    }
    // the tool's result (F012: a late repo map may follow it as a tagged context message)
    assert.equal(body.messages.filter((m: any) => !(m.role === 'user' && /^<repo_map late="true"/.test(String(m.content)))).at(-1).content, '42');
    return { content: '42' };
  });
  try {
    const r = await runNode(['--import', TSX, path.resolve('examples/sdk/basic.mts'), 'What is 6 times 7?'], isolatedEnv(llm.url));
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), '42');
    assert.match(r.stderr, /\[tool\] multiply → 42/);
    assert.match(r.stderr, /\[end_turn\] 1 tool call/);
  } finally {
    await llm.close();
  }
});

test('G6: createAgent / run / defineTool / defineSkill behave as documented (deny without onPermission)', async () => {
  const ws = tmpWorkspace({});
  const llm = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'shell_thing', arguments: { cmd: 'x' } }] } : { content: 'ok' }));
  let ran = 0;
  const t = defineTool<{ cmd: string }>({ name: 'shell_thing', kind: 'execute', description: 'Runs a thing', parameters: { type: 'object', properties: { cmd: { type: 'string' } } }, permission: (a) => ({ command: a.cmd }), run: () => (ran++, 'ran') });
  try {
    const r = await run('go', { workspace: ws, baseUrl: llm.url, model: 'mock-model', apiKey: 'sk-test-1234567890abcdef', loadUserConfig: false, tools: [t], config: { homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdkh-')), checkpoints: { enabled: false } } });
    assert.equal(r.stopReason, 'end_turn');
    assert.equal(ran, 0, 'an execute tool is denied without an approval handler');
    assert.equal(r.stats.refusals, 1);
    assert.ok(r.events.some((e) => e.type === 'refusal'));
  } finally {
    await llm.close();
  }
  assert.throws(() => defineTool({ name: 'bad name', kind: 'meta', description: '', parameters: {}, run: () => '' }), /invalid tool name/);
  assert.throws(() => defineTool({ name: 'x', kind: 'whatever' as any, description: '', parameters: {}, run: () => '' }), /kind must be/);
  assert.throws(() => defineSkill({ name: 'Bad', description: '', instructions: '' }), /invalid skill name/);
  assert.throws(() => defineSkill({ name: 'ok', description: '', instructions: '', files: { '../x': '' } }), /inside the skill/);
  const cfg = sdkConfig({ workspace: ws, baseUrl: 'http://h/v1', model: 'm', permissionMode: 'plan', loadUserConfig: false });
  assert.equal(cfg.profiles.default.baseUrl, 'http://h/v1');
  assert.equal(cfg.permissionMode, 'plan');
  let skillRoot = '';
  const agent = await createAgent({ workspace: ws, baseUrl: 'http://127.0.0.1:9/v1', loadUserConfig: false, mcp: false, skills: [defineSkill({ name: 'sdk-skill', description: 'd', instructions: 'body', files: { 'ref/x.md': 'more' } })], config: { homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdkh-')) } });
  try {
    assert.match(agent.skills.load('sdk-skill') ?? '', /body[\s\S]*ref\/x\.md/);
    skillRoot = agent.config.skills.dirs.at(-1)!;
    assert.ok(fs.existsSync(path.join(skillRoot, 'sdk-skill', 'SKILL.md')), 'the temp skill folder exists while the agent lives');
  } finally {
    await agent.dispose();
  }
  assert.ok(!fs.existsSync(skillRoot), 'B25: the temp skill folder is deleted when the agent is disposed');
});

test("T420: the application's own tools are always sent, also when tool search defers the harness's tools", async () => {
  const ws = tmpWorkspace({});
  const offered: string[][] = [];
  const llm = await startMockServer((b) => (offered.push(b.tools.map((t: any) => t.function.name)), { content: 'ok' }));
  const mk = (name: string, extra: Record<string, unknown> = {}) => defineTool({ name, kind: 'meta', readOnly: true, description: `the ${name} tool`, parameters: { type: 'object', properties: {} }, run: () => name, ...extra });
  const raw = { ...mk('raw_tool') } as any;
  delete raw.core; // a ToolDef built by hand, not through defineTool
  try {
    for (const toolSearch of ['on', 'auto']) {
      offered.length = 0;
      const r = await run('go', { workspace: ws, baseUrl: llm.url, model: 'mock-model', apiKey: 'sk-test-1234567890abcdef', loadUserConfig: false, mcp: false, tools: [mk('app_tool'), mk('lazy_tool', { defer: true }), raw], config: { homeDir: fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sdkh-')), checkpoints: { enabled: false }, agent: { toolSearch, review: 'off' } } });
      assert.equal(r.stopReason, 'end_turn');
      const first = offered[0]!;
      assert.ok(first.includes('tool_search'), `tool search is active (${toolSearch}): ${first.join(',')}`);
      assert.ok(first.includes('app_tool'), `the app's tool is offered with toolSearch ${toolSearch}: ${first.join(',')}`);
      assert.ok(first.includes('raw_tool'), `a hand-built app tool is offered too: ${first.join(',')}`);
      assert.ok(!first.includes('lazy_tool'), 'defineTool({defer: true}) lets tool search defer it');
      assert.ok(!first.includes('code_symbols'), 'harness tools outside the core set are still deferred');
    }
  } finally {
    await llm.close();
  }
});

test('B25: the SDK example imports the package the way the exports map allows', () => {
  const ex = fs.readFileSync(path.resolve('examples/sdk/basic.mts'), 'utf8');
  assert.ok(!/tugline\/dist\//.test(ex), 'no deep import into dist/');
  assert.match(ex, /'tugline\/sdk'/);
  assert.ok(JSON.parse(fs.readFileSync('package.json', 'utf8')).exports['./sdk']);
});

const hasPython = spawnSync('python3', ['--version']).status === 0;

test('G6 AC2: the Python client passes its tests against `tug serve` (WebSocket and stdio)', { skip: hasPython ? false : 'python3 is not available' }, async () => {
  const ws = tmpWorkspace({});
  const llm = await startMockServer((body) => {
    const last = body.messages.at(-1);
    if (last.role === 'user' && !String(last.content).startsWith('Before finishing')) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo py > py-made.txt' } }] };
    return { content: 'PY-OK' };
  });
  const token = 'py-test-token-' + Math.random().toString(36).slice(2);
  // the client's protocol is under test, not the in-product reviewer (whose mock answers would not be verdicts)
  const env = isolatedEnv(llm.url, { TUG_SERVER_TOKEN: token }, { agent: { review: 'off' } });
  const serve = spawn(process.execPath, ['--import', TSX, CLI, 'serve', '--port', '0'], { env, cwd: ws, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`tug serve did not start: ${err}`)), 30_000);
      serve.stderr.on('data', (d) => {
        err += d;
        const m = err.match(/listening on (ws:\/\/127\.0\.0\.1:\d+)/);
        if (m && /token: /.test(err)) {
          clearTimeout(t);
          resolve(m[1]);
        }
      });
    });
    assert.match(err, new RegExp(`token: ${token}`));
    // async spawn: the mock LLM runs in this process, so its event loop must stay free
    const py = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      const c = spawn('python3', ['-I', path.resolve('sdk/python/test_tugline_client.py'), '-v'], {
        env: { ...env, TUG_SERVER_URL: url, TUG_TEST_WORKSPACE: ws, TUG_STDIO_ARGV: JSON.stringify([process.execPath, '--import', TSX, CLI, 'serve', '--stdio']) },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const t = setTimeout(() => c.kill('SIGKILL'), 120_000);
      c.stdout.on('data', (d) => (stdout += d));
      c.stderr.on('data', (d) => (stderr += d));
      c.on('close', (status) => (clearTimeout(t), resolve({ status, stdout, stderr })));
    });
    assert.equal(py.status, 0, `${py.stdout}\n${py.stderr}`);
    assert.match(py.stderr, /Ran 4 tests[\s\S]*OK/);
  } finally {
    serve.kill('SIGTERM');
    await new Promise((r) => serve.once('close', r));
    await llm.close();
  }
});

// F030: the Java client (sdk/java) against a real `tug serve`. The cross-SDK contract scenarios are in
// test/parity/parity.test.ts and test/conformance (driver sdk-java); this is the SDK's own integration test.
const mavenBin = ((): string | undefined => {
  for (const c of [process.env.MAVEN_HOME ? path.join(process.env.MAVEN_HOME, 'bin', 'mvn') : '', 'mvn', '/opt/maven/bin/mvn'].filter(Boolean)) {
    if (spawnSync(c, ['-v'], { encoding: 'utf8' }).status === 0) return c;
  }
  return undefined;
})();
const hasJdk = spawnSync('javac', ['-version']).status === 0;

test('F030: the Java SDK passes its integration tests against `tug serve` (WebSocket; reviewer off, and a reviewed run)', { skip: !hasJdk ? 'no JDK (javac) is available' : !mavenBin ? 'Maven (mvn) is not available' : false, timeout: 300_000 }, async () => {
  // the same servers `npm run sdk:java` starts: ServeIntegrationTest on a server with agent.review "off" (it tests the
  // SDK's protocol), ServeReviewIntegrationTest on one with the default config (the reviewer on)
  const srv = await startJavaServers();
  try {
    const mvn = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
      // HOME stays the real one so Maven finds its local repository; the Java tests only need the TUG_* variables
      const c = spawn(mavenBin!, ['-B', '-ntp', '-f', path.resolve('sdk/java/pom.xml'), 'test', `-Dtest=${INTEGRATION_CLASSES.join(',')}`], {
        env: { ...process.env, ...srv.env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      const t = setTimeout(() => c.kill('SIGKILL'), 280_000);
      c.stdout.on('data', (d) => (stdout += d));
      c.stderr.on('data', (d) => (stderr += d));
      c.on('close', (status) => (clearTimeout(t), resolve({ status, stdout, stderr })));
    });
    assert.equal(mvn.status, 0, `${mvn.stdout}\n${mvn.stderr}`);
    assert.match(mvn.stdout, /Tests run: 5, Failures: 0, Errors: 0, Skipped: 0[^\n]*ServeIntegrationTest/);
    assert.match(mvn.stdout, /Tests run: 1, Failures: 0, Errors: 0, Skipped: 0[^\n]*ServeReviewIntegrationTest/);
    // the reviewed run really was reviewed, and the reviewer's read of .env (an "ask" it may not put to anyone) came
    // back refused inside the server; the Java test checks that its handler saw only the agent's bash
    const isReviewer = (b: any) => String(b.messages[0]?.content ?? '').includes('You are an independent code reviewer');
    const reviewer = srv.requests.filter(isReviewer);
    assert.ok(reviewer.length >= 3, `reviewer requests: ${reviewer.length}`);
    const readResult = String(reviewer.find((b: any) => b.messages.some((m: any) => m.role === 'tool'))?.messages.find((m: any) => m.role === 'tool')?.content ?? '');
    assert.ok(!readResult.includes('JAVA_FIXTURE_MARKER'), `the reviewer read .env without an approval: ${readResult.slice(0, 300)}`);
    assert.match(readResult, /cannot ask for or approve an escalation/);
  } finally {
    await srv.close();
  }
});

test('F030: the Java SDK has no runtime dependencies (the JDK only; JUnit in test scope)', () => {
  const pom = fs.readFileSync(path.resolve('sdk/java/pom.xml'), 'utf8');
  const deps = [...pom.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)].map((m) => m[1]!);
  assert.ok(deps.length > 0);
  for (const d of deps) assert.match(d, /<scope>test<\/scope>/, `non-test dependency in the pom: ${d.trim().slice(0, 80)}`);
  assert.match(pom, /<maven\.compiler\.release>17</);
  const dir = path.resolve('sdk/java/src/main/java/dev/tugline/sdk');
  const sources = fs.readdirSync(dir).filter((f) => f.endsWith('.java'));
  assert.ok(sources.includes('TuglineClient.java') && sources.includes('Json.java'));
  for (const f of sources) {
    for (const m of fs.readFileSync(path.join(dir, f), 'utf8').matchAll(/^import (?:static )?([\w.]+)/gm)) {
      assert.match(m[1]!, /^(?:java|javax)\./, `${f} imports ${m[1]}: the SDK may use only the JDK`);
    }
  }
});
