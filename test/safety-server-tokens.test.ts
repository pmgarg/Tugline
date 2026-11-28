/** R16: `tug serve` per-client tokens: a client can address only the sessions it created. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCliCommand } from '../src/core/commands.js';
import '../src/server/cli.js';
import { startServer } from '../src/server/server.js';
import { OhClient } from '../src/server/client.js';
import { TokenStore } from '../src/server/tokens.js';
import { startMockServer, testConfig, tmpWorkspace } from './helpers.js';

async function setup() {
  const ws = tmpWorkspace({});
  const llm = await startMockServer(() => ({ content: 'ok' }));
  const config = testConfig(llm.url, { checkpoints: { enabled: false }, agent: { requireVerification: false } });
  const srv = await startServer({ workspace: ws, config, port: 0, configFor: (_w, o) => ({ ...testConfig(llm.url, { checkpoints: { enabled: false }, agent: { requireVerification: false }, ...o }), homeDir: config.homeDir }) });
  return { ws, llm, srv, store: TokenStore.forHome(config.homeDir) };
}

const SESSION_METHODS: [string, (sid: string) => Record<string, unknown>][] = [
  ['session/prompt', (sid) => ({ sessionId: sid, text: 'hi' })],
  ['session/steer', (sid) => ({ sessionId: sid, text: 'x' })],
  ['session/enqueue', (sid) => ({ sessionId: sid, text: 'x' })],
  ['session/abort', (sid) => ({ sessionId: sid })],
  ['session/subscribe', (sid) => ({ sessionId: sid })],
  ['session/permissionReply', (sid) => ({ sessionId: sid, requestId: 'r', decision: 'allow' })],
  ['session/command', (sid) => ({ sessionId: sid, name: 'help' })],
  ['config/get', (sid) => ({ sessionId: sid })],
  ['config/set', (sid) => ({ sessionId: sid, key: 'permissionMode', value: 'auto' })],
  ['checkpoints/list', (sid) => ({ sessionId: sid })],
  ['jobs/list', (sid) => ({ sessionId: sid })],
  ['session/load', (sid) => ({ sessionId: sid })],
  ['session/delete', (sid) => ({ sessionId: sid })],
];

test('R16: a client token addresses only the sessions it created; another client sees them as unknown; the owner sees all', async () => {
  const { ws, llm, srv, store } = await setup();
  const a = store.issue('alice-laptop');
  const b = store.issue('bob-ci');
  assert.ok(!fs.readFileSync(store.file, 'utf8').includes(a.token), 'tokens are stored hashed');
  const A = await OhClient.connect(srv.url, a.token);
  const B = await OhClient.connect(srv.url, b.token);
  const O = await OhClient.connect(srv.url, srv.token);
  try {
    const sa = await A.createSession({ workspace: ws });
    const sb = await B.createSession({ workspace: ws });
    // B cannot reach A's session through any session-addressed method, and the error is the same as for a missing id
    for (const [m, params] of SESSION_METHODS) {
      await assert.rejects(B.request(m, params(sa.sessionId)), (e: Error) => /unknown session|no saved session/.test(e.message), `${m} must be refused`);
      await assert.rejects(B.request(m, params('no-such-session')), (e: Error) => /unknown session|no saved session/.test(e.message));
    }
    // listing shows only one's own
    const la = await A.request('session/list', { workspace: ws });
    assert.deepEqual(la.live.map((s: any) => s.sessionId), [sa.sessionId]);
    const lb = await B.request('session/list', { workspace: ws });
    assert.deepEqual(lb.live.map((s: any) => s.sessionId), [sb.sessionId]);
    // A uses its own session normally, also from a second connection with the same token (reconnect)
    assert.equal((await A.prompt(sa.sessionId, 'hi')).stopReason, 'end_turn');
    const A2 = await OhClient.connect(srv.url, a.token);
    assert.ok((await A2.request('jobs/list', { sessionId: sa.sessionId })).jobs);
    A2.close();
    // the owner (server token) sees and addresses all
    const lo = await O.request('session/list', { workspace: ws });
    assert.deepEqual(lo.live.map((s: any) => s.sessionId).sort(), [sa.sessionId, sb.sessionId].sort());
    assert.ok((await O.request('jobs/list', { sessionId: sb.sessionId })).jobs);
    // saved journals: a client can reload only its own
    assert.ok(!(await B.request('session/list', { workspace: ws })).saved.some((s: any) => s.sessionId === sa.sessionId));
  } finally {
    A.close();
    B.close();
    O.close();
    await srv.close();
    await llm.close();
  }
});

test('R16: only the owner manages client tokens; a revoked token can no longer authenticate and its connections close', async () => {
  const { llm, srv, store } = await setup();
  const O = await OhClient.connect(srv.url, srv.token);
  try {
    const issued = await O.request('tokens/issue', { label: 'ci' });
    assert.match(issued.token, /^ohc_/);
    const C = await OhClient.connect(srv.url, issued.token);
    await assert.rejects(C.request('tokens/issue', { label: 'x' }), /only the server owner/);
    await assert.rejects(C.request('tokens/list', {}), /only the server owner/);
    const listed = await O.request('tokens/list', {});
    assert.ok(listed.tokens.some((t: any) => t.id === issued.id && !('hash' in t)), 'the list never returns hashes');
    const closed = new Promise<void>((r) => (C as any).ws.once('close', () => r()));
    assert.deepEqual(await O.request('tokens/revoke', { id: issued.id }), { revoked: true });
    await closed;
    await assert.rejects(OhClient.connect(srv.url, issued.token), /authentication failed/);
    assert.equal(store.verify(issued.token), undefined);
    await assert.rejects(OhClient.connect(srv.url, 'ohc_wrong'), /authentication failed/);
  } finally {
    O.close();
    await srv.close();
    await llm.close();
  }
});

// ------------------------------------------------------------ review fixes (apps-2)

test('B24-ch03: revoking by LABEL (RPC) closes every open connection using a token of that label', async () => {
  const { llm, srv } = await setup();
  const O = await OhClient.connect(srv.url, srv.token);
  try {
    const a = await O.request('tokens/issue', { label: 'ci' });
    const b = await O.request('tokens/issue', { label: 'ci' });
    const A = await OhClient.connect(srv.url, a.token);
    const B = await OhClient.connect(srv.url, b.token);
    const closedA = new Promise<void>((r) => (A as any).ws.once('close', () => r()));
    const closedB = new Promise<void>((r) => (B as any).ws.once('close', () => r()));
    assert.deepEqual(await O.request('tokens/revoke', { id: 'ci' }), { revoked: true });
    await Promise.all([closedA, closedB]);
  } finally {
    O.close();
    await srv.close();
    await llm.close();
  }
});

test('S6: `tug serve tokens revoke` (another process editing the file) closes the open connections of that token', async () => {
  const { llm, srv, store } = await setup();
  const O = await OhClient.connect(srv.url, srv.token);
  try {
    const issued = await O.request('tokens/issue', { label: 'laptop' });
    const C = await OhClient.connect(srv.url, issued.token);
    const closed = new Promise<void>((r) => (C as any).ws.once('close', () => r()));
    const out: string[] = [];
    const config = testConfig(llm.url, {});
    // the CLI only edits the token file: the server notices on its own
    const code = await getCliCommand('serve')!.run(['tokens', 'revoke', 'laptop'], { config: { ...config, homeDir: path.dirname(store.file) }, workspace: process.cwd(), write: (t) => out.push(t) });
    assert.equal(code, 0, out.join(''));
    await Promise.race([closed, new Promise((_r, rej) => setTimeout(() => rej(new Error('connection still open 5s after the CLI revoked its token')), 5000))]);
    await assert.rejects(OhClient.connect(srv.url, issued.token), /authentication failed/);
  } finally {
    O.close();
    await srv.close();
    await llm.close();
  }
});

test('B24-ch03: a corrupt token file is never replaced: a .corrupt copy is kept, nothing is issued, nobody authenticates', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-tok-'));
  const store = new TokenStore(path.join(dir, 'server-tokens.json'));
  const first = store.issue('keep-me');
  fs.writeFileSync(store.file, '{"tokens": [ {oops');
  assert.throws(() => store.issue('new'), /corrupt/);
  assert.equal(fs.readFileSync(store.file, 'utf8'), '{"tokens": [ {oops', 'the corrupt file is untouched');
  assert.equal(fs.readFileSync(`${store.file}.corrupt`, 'utf8'), '{"tokens": [ {oops');
  assert.equal(store.verify(first.token), undefined, 'a corrupt store authenticates nobody');
  assert.throws(() => store.revoke('keep-me'), /corrupt/);
  // fixing the file (removing it) brings the store back
  fs.rmSync(store.file);
  assert.equal(store.issue('fresh').label, 'fresh');
});

test('B24-ch02: server.json is 0600 even when it already exists with a looser mode', async () => {
  const { writeServerInfo } = await import('../src/server/cli.js');
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-sj-')), 'server.json');
  fs.writeFileSync(f, '{"old":true}', { mode: 0o644 });
  fs.chmodSync(f, 0o644);
  writeServerInfo(f, { url: 'ws://127.0.0.1:1', token: 't', pid: 1 });
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).token, 't');
});

test('B24-ch03: a sync-throwing onAsk / onPlan / onElicit is answered safely (no unhandled rejection, a reply is sent)', async () => {
  const handlers = new Map<string, (p: any) => Promise<void> | void>();
  const sent: { method: string; params: any }[] = [];
  const peer: any = { onNotification: (m: string, f: any) => handlers.set(m, f), request: async (method: string, params: any) => void sent.push({ method, params }) };
  const boom = () => {
    throw new Error('sync boom');
  };
  new (OhClient as any)(peer, {}, { onAsk: boom, onPlan: boom, onElicit: boom });
  await handlers.get('session/ask')!({ sessionId: 's', requestId: 'a', question: 'q?' });
  await handlers.get('session/plan')!({ sessionId: 's', requestId: 'p', plan: 'do it' });
  await handlers.get('session/elicit')!({ sessionId: 's', requestId: 'e', request: {} });
  assert.deepEqual(sent.map((s) => [s.method, s.params.answer ?? s.params.approved ?? s.params.action]), [['session/askReply', ''], ['session/planReply', false], ['session/elicitReply', 'cancel']]);
});

test('B24-ch03 (C): the server reports the package version', async () => {
  const { SERVER_VERSION } = await import('../src/server/server.js');
  assert.equal(SERVER_VERSION, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
});
