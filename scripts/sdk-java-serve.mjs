/**
 * The servers the Java SDK's integration tests run against (sdk/java ServeIntegrationTest and
 * ServeReviewIntegrationTest), shared by `npm run sdk:java` and test/platform-sdk.test.ts so both run the same thing.
 *
 * One mock LLM (scripts/mock-openai.mjs) and two real `tug serve` processes, each with its own isolated home:
 * - the SDK server, with `agent.review: "off"` in its user config: ServeIntegrationTest tests the SDK's protocol
 *   (prompt, events, permission callbacks, deny on no or a failing handler, set mode), so the in-product reviewer
 *   is switched off explicitly rather than left to the default;
 * - the review server, with the default config (the reviewer is on, "auto"): ServeReviewIntegrationTest checks that
 *   a reviewed run works through the SDK (review events arrive in the stream, the reviewer's own tool calls never
 *   reach the client's permission handler, the run ends normally).
 *
 * The mock LLM: the main agent runs one bash call (`echo java > java-made.txt`) on the first prompt and then answers
 * "JAVA-OK"; after a review block it answers "JAVA-FIXED". The reviewer (its own system prompt): in round 1 it reads the
 * workspace's .env (a secret file: an "ask" in ask mode, which the reviewer may never put to a person: denied),
 * then returns needs_work with one issue; in round 2 it returns pass.
 *
 * The CLI comes from the source (src/cli/main.ts through tsx) when tsx is installed, else from the build
 * (dist/cli/main.js); `findCli()` says which, or why neither is there.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startMockOpenAI } from './mock-openai.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** How to start `tug`: {argv} (node arguments before the CLI's own), or {missing} with the reason. */
export function findCli(root = ROOT) {
  const tsx = path.join(root, 'node_modules/tsx/dist/loader.mjs');
  const src = path.join(root, 'src/cli/main.ts');
  if (fs.existsSync(tsx) && fs.existsSync(src)) return { argv: ['--import', pathToFileURL(tsx).href, src], from: 'source (src/cli/main.ts via tsx)' };
  const dist = path.join(root, 'dist/cli/main.js');
  if (fs.existsSync(dist)) return { argv: [dist], from: 'build (dist/cli/main.js)' };
  return { missing: 'neither tsx (npm install) nor a built CLI (npm run build) is available to start `tug serve`' };
}

const REVIEWER_MARK = 'You are an independent code reviewer';
const text = (m) => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.map((p) => p.text ?? '').join('\n') : '');

/** The mock LLM's replies (exported for tests). `secret` is the secret file the reviewer tries to read. */
export function javaScript(secret) {
  let n = 0;
  return (body) => {
    const msgs = body.messages ?? [];
    const call = (name, args) => ({ toolCalls: [{ id: `call_java_${++n}`, name, arguments: JSON.stringify(args) }] });
    if (text(msgs[0]).includes(REVIEWER_MARK)) {
      const prompt = text(msgs.find((m) => m.role === 'user'));
      const round1 = /Review round 1 of/.test(prompt);
      if (round1 && !msgs.some((m) => m.role === 'tool')) return call('read_file', { path: secret });
      return { content: JSON.stringify(round1 ? { verdict: 'needs_work', issues: [{ file: 'java-made.txt', line: 1, problem: 'JAVA-REVIEW-ISSUE: the file is not mentioned in the answer', fix: 'mention it' }] } : { verdict: 'pass', issues: [] }) };
    }
    const last = msgs.at(-1);
    if (last?.role === 'user' && !msgs.some((m) => m.role === 'tool')) return call('bash', { command: 'echo java > java-made.txt' });
    return { content: msgs.some((m) => m.role === 'user' && text(m).startsWith('[review]')) ? 'JAVA-FIXED: wrote java-made.txt' : 'JAVA-OK' };
  };
}

function startServe(cli, { llmUrl, home, cwd, token }) {
  const env = { ...process.env, HOME: home, TUG_HOME: path.join(home, '.tugline'), TUG_BASE_URL: llmUrl, TUG_MODEL: 'mock-model', TUG_API_KEY: 'mock-api-key', TUG_CONTEXT_WINDOW: '32768', TUG_MAX_OUTPUT_TOKENS: '1024', TUG_SERVER_TOKEN: token };
  const p = spawn(process.execPath, [...cli.argv, 'serve', '--port', '0'], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  const url = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`tug serve did not start in 60 s: ${err.slice(-2000)}`)), 60_000);
    p.once('exit', (code) => (clearTimeout(t), reject(new Error(`tug serve exited (${code}): ${err.slice(-2000)}`))));
    p.stderr.on('data', (d) => {
      err += d;
      const m = err.match(/listening on (ws:\/\/127\.0\.0\.1:\d+)/);
      if (m && /token: /.test(err)) (clearTimeout(t), resolve(m[1]));
    });
  });
  p.stdout.resume();
  return { url, stop: () => (p.exitCode !== null ? Promise.resolve() : new Promise((r) => (p.once('close', r), p.kill('SIGTERM')))) };
}

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/**
 * Starts the mock LLM and both servers. Returns `env` (the variables the Java tests read), `requests` (what the mock
 * LLM received), `workspaces` and `close()`. Throws when the CLI is missing (check findCli() first).
 */
export async function startJavaServers({ root = ROOT } = {}) {
  const cli = findCli(root);
  if (cli.missing) throw new Error(cli.missing);
  const dirs = [];
  const mk = (p) => (dirs.push(tmp(p)), dirs.at(-1));
  const sdkHome = mk('tug-java-home-');
  fs.mkdirSync(path.join(sdkHome, '.tugline'), { recursive: true });
  fs.writeFileSync(path.join(sdkHome, '.tugline', 'config.json'), JSON.stringify({ agent: { review: 'off' } }));
  const reviewHome = mk('tug-java-rhome-'); // no config: the default, reviewer "auto"
  const sdkWs = mk('tug-java-ws-');
  const reviewWs = mk('tug-java-rws-');
  // a secret file: reading it is an "ask" in ask mode, which the reviewer may never put to a person
  fs.writeFileSync(path.join(reviewWs, '.env'), 'JAVA_FIXTURE_MARKER=only-a-fixture\n');
  const secret = '.env';
  const llm = await startMockOpenAI({ script: javaScript(secret) });
  const token = () => 'java-test-token-' + Math.random().toString(36).slice(2);
  const t1 = token();
  const t2 = token();
  const servers = [startServe(cli, { llmUrl: llm.url, home: sdkHome, cwd: sdkWs, token: t1 }), startServe(cli, { llmUrl: llm.url, home: reviewHome, cwd: reviewWs, token: t2 })];
  const close = async () => {
    await Promise.all(servers.map((s) => s.stop()));
    await llm.close();
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true, maxRetries: 2 });
  };
  try {
    const [u1, u2] = await Promise.all(servers.map((s) => s.url));
    return {
      cli: cli.from,
      requests: llm.requests,
      workspaces: { sdk: sdkWs, review: reviewWs },
      secret,
      env: { TUG_SERVER_URL: u1, TUG_SERVER_TOKEN: t1, TUG_TEST_WORKSPACE: sdkWs, TUG_REVIEW_SERVER_URL: u2, TUG_REVIEW_SERVER_TOKEN: t2, TUG_REVIEW_TEST_WORKSPACE: reviewWs },
      close,
    };
  } catch (e) {
    await close();
    throw e;
  }
}

/** The integration test classes and how many tests each has (sdk:java checks none of them was skipped). */
export const INTEGRATION_CLASSES = ['ServeIntegrationTest', 'ServeReviewIntegrationTest'];
