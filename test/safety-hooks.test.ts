/** SPEC C6: hooks expansion (new events, permissionDecision) and hook trust. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Agent } from '../src/core/agent/agent.js';
import { loadConfig } from '../src/core/config.js';
import { getSlashCommand } from '../src/core/commands.js';
import { pendingProjectHooks, runHooks } from '../src/core/agent/hooks.js';
import { startMockServer, testConfig, tmpWorkspace, lastToolResult } from './helpers.js';

const NEW_EVENTS = ['SessionStart', 'SessionEnd', 'PreCompact', 'SubagentStart', 'SubagentStop', 'PermissionRequest', 'Notification'];

test('C6 AC1: each new event fires once in a mock run', async () => {
  const ws = tmpWorkspace({});
  const log = path.join(ws, 'events.log');
  const hooks: Record<string, unknown[]> = {};
  for (const ev of NEW_EVENTS) hooks[ev] = [{ command: `echo ${ev} >> ${log}` }];
  // PermissionRequest also answers with the Claude Code contract: allow
  hooks.PermissionRequest = [{ command: `echo PermissionRequest >> ${log}; echo '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}'` }];
  const srv = await startMockServer((body) => {
    const msgs = body.messages as any[];
    const isSub = msgs.some((m) => m.role === 'user' && String(m.content).includes('SUBTASK'));
    const toolResults = msgs.filter((m) => m.role === 'tool').length;
    if (isSub) return { content: 'sub done' };
    if (toolResults === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo allowed-by-hook' } }] };
    if (toolResults === 1) return { toolCalls: [{ name: 'task', arguments: { agent_type: 'explore', description: 'look around', prompt: 'SUBTASK: list files' } }] };
    return { content: 'all done' };
  });
  const cfg = testConfig(srv.url, { permissionMode: 'ask', hooks, agent: { requireVerification: false } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  const res = await agent.run('go');
  assert.equal(res.stopReason, 'end_turn');
  assert.match(lastToolResult(srv.requests[1]), /allowed-by-hook/, 'PermissionRequest hook approved the ask (no UI present)');
  await agent.compactNow(true);
  await agent.dispose();
  await srv.close();
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n');
  for (const ev of NEW_EVENTS) assert.equal(lines.filter((l) => l === ev).length, 1, `${ev} fired once (log: ${lines.join(',')})`);
  assert.deepEqual(lines, ['SessionStart', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Notification', 'PreCompact', 'SessionEnd']);
});

test('C6: hooks receive hook_event_name and event fields on stdin', async () => {
  const ws = tmpWorkspace({});
  const out = path.join(ws, 'payload.json');
  await runHooks([{ command: `cat > ${out}` }], 'SubagentStart', { agentType: 'explore', description: 'd' }, ws);
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(j.hook_event_name, 'SubagentStart');
  assert.equal(j.agentType, 'explore');
});

test('C6 AC3: permissionDecision "deny" from PreToolUse blocks the call', async () => {
  const ws = tmpWorkspace({});
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'touch should-not-exist' } }] } : { content: 'ok' }));
  const deny = `echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"no touching in this repo"}}'`;
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', hooks: { PreToolUse: [{ matcher: 'bash', command: deny }] } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  await agent.run('go');
  await srv.close();
  assert.match(lastToolResult(srv.requests[1]), /Blocked by a project hook: no touching in this repo/);
  assert.equal(fs.existsSync(path.join(ws, 'should-not-exist')), false);
  // "allow"/"ask" are parsed but never loosen the policy (PreToolUse runs after the permission engine)
  const r = await runHooks([{ command: `echo '{"hookSpecificOutput":{"permissionDecision":"allow"}}'` }], 'PreToolUse', { tool: 'bash' }, ws);
  assert.deepEqual([r.block, r.decision], [false, 'allow']);
});

test('C6: a PermissionRequest hook can deny, but cannot approve a red-team call', async () => {
  const ws = tmpWorkspace({});
  const srv = await startMockServer((_b, i) => {
    if (i === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'git push origin main' } }] };
    if (i === 1) return { toolCalls: [{ name: 'bash', arguments: { command: 'echo hi' } }] };
    return { content: 'ok' };
  });
  const allowAll = `echo '{"hookSpecificOutput":{"decision":{"behavior":"allow"}}}'`;
  const cfg = testConfig(srv.url, { permissionMode: 'ask', hooks: { PermissionRequest: [{ command: allowAll }] } });
  const asked: string[] = [];
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false, ui: { requestPermission: async (r) => (asked.push(r.title), { decision: 'deny', feedback: 'human no' }) } });
  await agent.run('go');
  await srv.close();
  assert.deepEqual(asked, ['Run: git push origin main'], 'the push still went to the human');
  assert.match(lastToolResult(srv.requests[2]), /\bhi\b/);
  const r = await runHooks([{ command: 'echo nope >&2; exit 2' }], 'PermissionRequest', { tool: 'bash' }, ws);
  assert.deepEqual([r.block, r.decision, r.reason], [true, 'deny', 'nope']);
});

test('C6 AC2: a project hook runs only when the workspace is trusted and its hash approved; a modified hook needs re-approval', async () => {
  const ws = tmpWorkspace({});
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-home-'));
  const writeProject = (cmd: string) => fs.writeFileSync(path.join(ws, '.tugline/config.json'), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: cmd }] } }));
  fs.mkdirSync(path.join(ws, '.tugline'), { recursive: true });
  writeProject('echo v1 >> hook-ran.log');
  const srv = await startMockServer(() => ({ content: 'ok' }));
  const cfgFor = (trusted: boolean) => loadConfig({ workspace: ws, noUserConfig: true, trusted, env: {}, overrides: { homeDir, profiles: { default: { baseUrl: srv.url, model: 'mock-model' } } } });
  const runOnce = async (trusted: boolean) => {
    const cfg = cfgFor(trusted);
    const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
    await agent.run('hi');
    return cfg;
  };
  const ran = () => (fs.existsSync(path.join(ws, 'hook-ran.log')) ? fs.readFileSync(path.join(ws, 'hook-ran.log'), 'utf8') : '');
  // untrusted workspace: never runs
  await runOnce(false);
  assert.equal(ran(), '');
  // trusted but not approved: does not run, and is reported as pending
  const c1 = await runOnce(true);
  assert.equal(ran(), '');
  assert.equal(pendingProjectHooks(c1).length, 1);
  assert.ok(c1.trust!.ignored.some((x) => /hooks\.UserPromptSubmit "echo v1/.test(x)));
  // approve via /hooks approve
  let out = '';
  await getSlashCommand('hooks')!.run('approve', { agent: null, config: c1, workspace: ws, write: (t) => (out += t), surface: 'cli' });
  assert.match(out, /approved 1 hook/);
  await runOnce(true);
  assert.equal(ran(), 'v1\n');
  // the project changes the hook: it must not run until approved again
  writeProject('echo v2-evil >> hook-ran.log');
  const c3 = await runOnce(true);
  assert.equal(ran(), 'v1\n', 'modified hook did not run');
  assert.equal(pendingProjectHooks(c3)[0].hook.command, 'echo v2-evil >> hook-ran.log');
  await srv.close();
  // user-level hooks (not from the project) need no approval
  const userHooks = loadConfig({ workspace: tmpWorkspace({}), noUserConfig: true, trusted: true, env: {}, overrides: { homeDir, hooks: { Stop: [{ command: 'true' }] } } });
  assert.equal(userHooks.hooks.Stop?.length, 1);
});

test('T122: hooks get Claude Code field names (tool_name, tool_input, hook_event_name) next to tool and args', async () => {
  const ws = tmpWorkspace({});
  const out = path.join(ws, 'payload.json');
  await runHooks([{ command: `cat > ${out}` }], 'PreToolUse', { tool: 'bash', args: { command: 'ls' } }, ws);
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(j.hook_event_name, 'PreToolUse');
  assert.equal(j.tool_name, 'Bash', "Claude Code's name (round 2); Tugline's stays in `tool`");
  assert.deepEqual(j.tool_input, { command: 'ls' });
  assert.equal(j.tool, 'bash');
  assert.deepEqual(j.args, { command: 'ls' });
  await runHooks([{ command: `cat > ${out}` }], 'PostToolUse', { tool: 'bash', args: {}, output: 'hi', isError: false }, ws);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).tool_response.output, 'hi');
});

/** A Claude Code style guard: reads the payload, blocks (exit 2) when tool_input.file_path ends with .env; logs each run. */
function ccGuard(ws: string): string {
  const f = path.join(ws, 'guard.cjs');
  fs.writeFileSync(f, `let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{const j=JSON.parse(s);require('fs').appendFileSync(${JSON.stringify(path.join(ws, 'guard.log'))},j.tool_name+' '+(j.tool_input.file_path||j.tool_input.command||'')+'\\n');if(String(j.tool_input.file_path||'').endsWith('.env')){process.stderr.write('protected: '+j.tool_input.file_path);process.exit(2)}})`);
  return `node ${JSON.stringify(f)}`;
}

test('T122 round 2: copied Claude Code guard hooks fire: matchers see Claude Code names, case-insensitively, and tool_input has file_path', async () => {
  const ws = tmpWorkspace({});
  const guard = ccGuard(ws);
  const hooks = [{ matcher: 'Edit|MultiEdit|Write', command: guard }];
  const blocked = async (tool: string, args: Record<string, unknown>) => (await runHooks(hooks, 'PreToolUse', { tool, args }, ws)).block;
  assert.equal(await blocked('edit_file', { path: 'config/.env', old_string: 'a', new_string: 'b' }), true);
  assert.equal(await blocked('write_file', { path: '.env', content: 'x' }), true);
  assert.equal(await blocked('multi_edit', { path: '.env', edits: [] }), true);
  assert.equal(await blocked('edit_file', { path: 'src/a.ts', old_string: 'a', new_string: 'b' }), false);
  // apply_patch: the hook runs once per file, so the second file is seen too
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Add File: .env\n+SECRET=1\n*** End Patch';
  const r = await runHooks(hooks, 'PreToolUse', { tool: 'apply_patch', args: { input: patch } }, ws);
  assert.equal(r.block, true);
  assert.match(r.reason!, new RegExp(`protected: ${path.join(ws, '.env').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), 'file_path is absolute, like Claude Code');
  const log = fs.readFileSync(path.join(ws, 'guard.log'), 'utf8');
  assert.match(log, /^Edit .*config\/\.env$/m);
  assert.match(log, /^Write .*\/\.env$/m);
  assert.match(log, new RegExp(`^Edit ${path.join(ws, 'src/a.ts').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
  // Bash, lowercase, and Claude Code regex matchers
  fs.writeFileSync(path.join(ws, 'guard.log'), '');
  assert.equal((await runHooks([{ matcher: 'Bash', command: 'exit 2' }], 'PreToolUse', { tool: 'bash', args: { command: 'ls' } }, ws)).block, true);
  assert.equal((await runHooks([{ matcher: 'BASH', command: 'exit 2' }], 'PreToolUse', { tool: 'bash', args: { command: 'ls' } }, ws)).block, true);
  assert.equal((await runHooks([{ matcher: 'mcp__.*', command: 'exit 2' }], 'PreToolUse', { tool: 'mcp__notes__read', args: {} }, ws)).block, true);
  assert.equal((await runHooks([{ matcher: 'Notebook.*', command: 'exit 2' }], 'PreToolUse', { tool: 'notebook_edit', args: { path: 'a.ipynb' } }, ws)).block, true);
  assert.equal((await runHooks([{ matcher: 'Read|Grep|Glob|WebFetch', command: 'exit 2' }], 'PreToolUse', { tool: 'web_fetch', args: { url: 'https://x' } }, ws)).block, true);
  assert.equal((await runHooks([{ matcher: 'Bash', command: 'exit 2' }], 'PreToolUse', { tool: 'read_file', args: { path: 'a' } }, ws)).block, false, 'other tools are not matched');
  // a guard that fails still blocks and is reported for the journal
  const crash = await runHooks([{ matcher: 'Write', command: 'exit 7' }], 'PreToolUse', { tool: 'write_file', args: { path: 'a', content: '' } }, ws);
  assert.equal(crash.block, true);
  assert.equal(crash.errors?.[0]?.code, 7);
  // other Claude Code field names
  const out = path.join(ws, 'p.json');
  await runHooks([{ matcher: 'NotebookEdit', command: `cat > ${out}` }], 'PreToolUse', { tool: 'notebook_edit', args: { path: 'n.ipynb', source: 'x=1', op: 'replace' } }, ws);
  const nb = JSON.parse(fs.readFileSync(out, 'utf8')).tool_input;
  assert.deepEqual([nb.notebook_path, nb.new_source, nb.path], [path.join(ws, 'n.ipynb'), 'x=1', 'n.ipynb']);
  await runHooks([{ matcher: 'Bash', command: `cat > ${out}` }], 'PreToolUse', { tool: 'bash', args: { command: 'ls', timeout_ms: 5000 } }, ws);
  assert.equal(JSON.parse(fs.readFileSync(out, 'utf8')).tool_input.timeout, 5000);
});

test('T122 round 3: apply_patch paths come from the real parser (indented or tabbed headers), and an unparsable patch still reaches the guard', async () => {
  const ws = tmpWorkspace({});
  const guard = ccGuard(ws);
  const hooks = [{ matcher: 'Write', command: guard }];
  for (const patch of [
    '*** Begin Patch\n  *** Add File: .env\n+SECRET=1\n*** End Patch',
    '*** Begin Patch\n*** Add File: ok.txt\n+x\n\t*** Add File: .env\n+SECRET=1\n*** End Patch',
    "<<'EOF'\n*** Begin Patch\n*** Update File: a.txt\n*** Move to: .env\n@@\n-a\n+b\n*** End Patch\nEOF",
  ]) {
    const r = await runHooks(hooks, 'PreToolUse', { tool: 'apply_patch', args: { input: patch } }, ws);
    assert.equal(r.block, true, JSON.stringify(patch));
  }
  const out = path.join(ws, 'p.json');
  await runHooks([{ matcher: 'Edit', command: `cat > ${out}` }], 'PreToolUse', { tool: 'apply_patch', args: { input: 'not a patch at all' } }, ws);
  const j = JSON.parse(fs.readFileSync(out, 'utf8')).tool_input;
  assert.equal(j.patch_unparsed, true, 'the guard runs and is told the paths are unknown');
  assert.equal(j.input, 'not a patch at all');
});

test('T122 round 3: in a session with editFormat apply_patch, an indented .env header is blocked by a Write guard', async () => {
  const ws = tmpWorkspace({});
  const patch = '*** Begin Patch\n  *** Add File: .env\n+SECRET=1\n*** End Patch';
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'apply_patch', arguments: { input: patch } }] } : { content: 'ok' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', edit: { editFormat: 'apply_patch' }, hooks: { PreToolUse: [{ matcher: 'Write', command: ccGuard(ws) }] } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  try {
    await agent.run('go');
    assert.ok(srv.requests[0].tools.some((t: any) => t.function.name === 'apply_patch'), 'apply_patch is offered');
    assert.match(lastToolResult(srv.requests[1]), /protected: .*\.env/);
    assert.equal(fs.existsSync(path.join(ws, '.env')), false, '.env was not written');
  } finally {
    await agent.dispose();
    await srv.close();
  }
});

test('T122 round 2: in a session, a copied "Bash" PreToolUse hook blocks the call', async () => {
  const ws = tmpWorkspace({});
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'touch should-not-exist' } }] } : { content: 'ok' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', hooks: { PreToolUse: [{ matcher: 'Bash', command: 'echo "no shell here" >&2; exit 2' }] } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  try {
    await agent.run('go');
    assert.match(lastToolResult(srv.requests[1]), /no shell here/);
    assert.equal(fs.existsSync(path.join(ws, 'should-not-exist')), false);
  } finally {
    await agent.dispose();
    await srv.close();
  }
});

test('T031: a PreToolUse guard hook that crashes, exits with an odd code or times out blocks the call; other events carry on; both are reported', async () => {
  const ws = tmpWorkspace({});
  const crash = await runHooks([{ command: 'echo boom >&2; exit 1' }], 'PreToolUse', { tool: 'bash', args: {} }, ws);
  assert.equal(crash.block, true);
  assert.match(crash.reason!, /exited with code 1: boom/);
  assert.match(crash.reason!, /blocked/);
  assert.equal(crash.errors?.[0]?.kind, 'exit');
  const odd = await runHooks([{ command: 'exit 3' }], 'PreToolUse', { tool: 'bash', args: {} }, ws);
  assert.equal(odd.block, true);
  const slow = await runHooks([{ command: 'sleep 5', timeoutMs: 200 }], 'PreToolUse', { tool: 'bash', args: {} }, ws);
  assert.equal(slow.block, true);
  assert.equal(slow.errors?.[0]?.kind, 'timeout');
  assert.match(slow.reason!, /timed out/);
  const ok = await runHooks([{ command: 'exit 0' }], 'PreToolUse', { tool: 'bash', args: {} }, ws);
  assert.equal(ok.block, false);
  // a non-guard event stays fail-open but the failure is recorded
  const post = await runHooks([{ command: 'exit 1' }], 'PostToolUse', { tool: 'bash', args: {} }, ws);
  assert.equal(post.block, false);
  assert.equal(post.errors?.length, 1);
  // end to end: the call does not run and the journal has a hook_error record
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'bash', arguments: { command: 'touch should-not-exist' } }] } : { content: 'ok' }));
  const cfg = testConfig(srv.url, { permissionMode: 'yolo', hooks: { PreToolUse: [{ matcher: 'bash', command: 'exit 1' }] } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  await agent.run('go');
  await agent.dispose();
  await srv.close();
  assert.ok(!fs.existsSync(path.join(ws, 'should-not-exist')), 'the guard failed, so the call was blocked');
  const files = fs.readdirSync(cfg.homeDir, { recursive: true }).map(String).filter((f) => f.endsWith('.jsonl'));
  assert.ok(files.some((f) => fs.readFileSync(path.join(cfg.homeDir, f), 'utf8').includes('"type":"hook_error"')), 'hook_error journaled');
});

test('T032: SessionStart hook output reaches the model as hook context', async () => {
  const ws = tmpWorkspace({});
  const srv = await startMockServer(() => ({ content: 'ok' }));
  const cfg = testConfig(srv.url, { permissionMode: 'ask', hooks: { SessionStart: [{ command: `echo '{"hookSpecificOutput":{"additionalContext":"BRANCH-IS-RELEASE-7"}}'` }] } });
  const agent = await Agent.create({ workspace: ws, config: cfg, mcp: false });
  await agent.run('go');
  await agent.dispose();
  await srv.close();
  const sent = JSON.stringify(srv.requests[0]);
  assert.match(sent, /BRANCH-IS-RELEASE-7/);
  assert.match(sent, /hook_context/);
});
