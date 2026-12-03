/**
 * F012-F015 (area `speed`): the first model request never waits for the repo map, the map stays current incrementally,
 * every auxiliary model call is routed by role, and a connection setup suggests a small sibling model.
 * (F016, the latency budgets, is in latency-budget.test.ts.)
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Agent } from '../src/core/agent/agent.js';
import { buildRepoMap, clearRepoMapCache, repoMapCounters, resetRepoMapCounters, setDefExtractorLoader } from '../src/core/context/repomap.js';
import { coreSettings, ROLE_TABLE, roleProfile, roleReport, SMALL_ROLES } from '../src/core/context/settings.js';
import { modelFamily, paramsB, suggestSmallModel } from '../src/core/llm/sibling.js';
import { roleLines, roleSummary } from '../vscode/src/roleStatus.js';
import { startMockServer, testConfig, tmpWorkspace } from './helpers.js';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const users = (body: any): string[] => body.messages.filter((m: any) => m.role === 'user').map((m: any) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content)));
const sys = (body: any): string => String(body.messages.find((m: any) => m.role === 'system')?.content ?? '');
const count = (texts: string[], re: RegExp) => texts.join('\n').match(re)?.length ?? 0;

function files(n = 3): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < n; i++) out[`src/mod${i}.ts`] = `export function handler${i}(x: number): number {\n  return x + ${i};\n}\n`;
  return out;
}

/** An extractor that holds every file until `release()` (a repo map that is slow to build, deterministically). */
function gatedExtractor() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started = 0;
  setDefExtractorLoader(async () => ({
    engine: 'gated-test',
    extract: async () => {
      started++;
      await gate;
      return undefined; // regexes
    },
  }));
  return { release: () => release(), started: () => started };
}

// ------------------------------------------------------------------------------------------------ F012

test('F012: agent.repoMapWaitMs defaults to 0 (never wait) and a positive value is an explicit opt-in', () => {
  assert.equal(coreSettings({ agent: {} } as any).repoMapWaitMs, 0);
  assert.equal(coreSettings({ agent: { repoMapWaitMs: 1500 } } as any).repoMapWaitMs, 1500);
});

test('F012: the first request does not wait for a slow repo map; it arrives at the next turn boundary as one tagged context message, system prompt and history untouched', { timeout: 60_000 }, async () => {
  const slow = gatedExtractor();
  const ws = tmpWorkspace(files());
  let t1 = 0;
  const srv = await startMockServer((_b, i) => {
    if (i === 0) return { toolCalls: [{ name: 'bash', arguments: { command: 'true' } }] };
    if (i === 1) {
      slow.release(); // the build can finish now; the next tool call gives it time
      return { toolCalls: [{ name: 'bash', arguments: { command: 'sleep 1' } }] };
    }
    t1 = i;
    return { content: 'done' };
  });
  const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 1500, repoMapCache: false } }), mcp: false });
  try {
    // if the first request waited for the map, this would never return: the extractor is closed until request #2
    await agent.run('look around');
    assert.equal(srv.requests.length, 3);
    assert.equal(count(users(srv.requests[0]), /<repo_map/g), 0, 'request 1: no map, it did not wait');
    assert.equal(count(users(srv.requests[1]), /<repo_map/g), 0, 'request 2: still building');
    const last = users(srv.requests[2]);
    assert.equal(count(last, /<repo_map late="true"/g), 1, 'attached once, tagged, at a later turn boundary');
    assert.match(last.join('\n'), /handler1/);
    assert.equal(sys(srv.requests[2]).includes('<repo_map'), false, 'never in the system prompt');
    assert.equal(sys(srv.requests[0]), sys(srv.requests[2]), 'the system prompt is byte-stable within the run');
    assert.deepEqual(srv.requests[2].messages.slice(0, srv.requests[1].messages.length), srv.requests[1].messages, 'history is append-only');
    assert.ok(t1 === 2);
    // and not again on a later turn or prompt
    await agent.run('and again');
    assert.equal(count(users(srv.requests.at(-1)), /<repo_map/g), 1, 'still once');
  } finally {
    setDefExtractorLoader(undefined);
    await agent.dispose();
    await srv.close();
  }
});

test('F012: when the map is already built (prewarm), the first request carries it in the prompt', { timeout: 60_000 }, async () => {
  const ws = tmpWorkspace(files());
  const srv = await startMockServer(() => ({ content: 'ok' }));
  const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 1500, repoMapCache: false } }), mcp: false });
  try {
    await agent.prewarm();
    await agent.run('fix handler2');
    const u = users(srv.requests[0]);
    assert.equal(count(u, /<repo_map(?! late)/g), 1);
    assert.match(u.join('\n'), /handler2/);
  } finally {
    await agent.dispose();
    await srv.close();
  }
});

test('F012: repoMapWaitMs > 0 is an explicit opt-in to waiting: the first request carries the map', { timeout: 60_000 }, async () => {
  setDefExtractorLoader(async () => ({ engine: 'slow-test', extract: async () => (await sleep(80), undefined) }));
  const ws = tmpWorkspace(files(2));
  const srv = await startMockServer(() => ({ content: 'ok' }));
  const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 1500, repoMapWaitMs: 10_000, repoMapCache: false } }), mcp: false });
  try {
    await agent.run('hi');
    assert.equal(count(users(srv.requests[0]), /<repo_map/g), 1, 'waited for it');
  } finally {
    setDefExtractorLoader(undefined);
    await agent.dispose();
    await srv.close();
  }
});

// ------------------------------------------------------------------------------------------------ F013

test('F013: an unchanged repository is not re-ranked, and an edit re-parses only the edited file', async () => {
  clearRepoMapCache();
  const ws = tmpWorkspace(files(6));
  resetRepoMapCounters();
  const a = await buildRepoMap(ws, { tokens: 1500 });
  assert.equal(repoMapCounters.parsed, 6, 'the first build parses every file');
  assert.equal(repoMapCounters.ranks, 1);
  // nothing changed: no parse, no new ranking, the previous map comes back
  const b = await buildRepoMap(ws, { tokens: 1500 });
  assert.equal(repoMapCounters.parsed, 6, 'no file parsed again');
  assert.equal(repoMapCounters.ranks, 1, 'no full rebuild');
  assert.equal(repoMapCounters.memoHits, 1);
  assert.equal(b.unchanged, true);
  assert.equal(b.text, a.text);
  assert.equal(b.scan?.reparsed, 0);
  // an edit (the size changes): exactly one file is parsed and the new definition is in the map
  fs.writeFileSync(path.join(ws, 'src/mod3.ts'), 'export function handler3(x: number): number {\n  return x + 3;\n}\nexport function brandNewThing(y: string): string {\n  return y;\n}\n');
  const c = await buildRepoMap(ws, { tokens: 1500 });
  assert.equal(repoMapCounters.parsed, 7, 'only the edited file was parsed');
  assert.equal(c.scan?.reparsed, 1);
  assert.equal(repoMapCounters.ranks, 2);
  assert.match(c.text, /brandNewThing/);
  assert.doesNotMatch(a.text, /brandNewThing/);
});

test('F013: an update between turns is bounded: at most maxReparse files per call, the rest on the next call', async () => {
  clearRepoMapCache();
  const ws = tmpWorkspace(files(6));
  await buildRepoMap(ws, { tokens: 1500 });
  for (let i = 0; i < 6; i++) fs.appendFileSync(path.join(ws, `src/mod${i}.ts`), `export const extra${i}Value = ${i};\nexport function extra${i}Fn(): number {\n  return ${i};\n}\n`);
  resetRepoMapCounters();
  const r1 = await buildRepoMap(ws, { tokens: 4000, maxReparse: 2 });
  assert.equal(r1.scan?.reparsed, 2);
  assert.equal(r1.scan?.partial, true);
  const r2 = await buildRepoMap(ws, { tokens: 4000, maxReparse: 2 });
  assert.equal(r2.scan?.reparsed, 2);
  const r3 = await buildRepoMap(ws, { tokens: 4000, maxReparse: 2 });
  assert.equal(r3.scan?.reparsed, 2);
  assert.equal(r3.scan?.partial, undefined, 'caught up');
  assert.equal(repoMapCounters.parsed, 6);
  assert.match(r3.text, /extra5Fn/);
});

test('F013: after the agent edits files, the map is refreshed in the background by re-parsing only what changed', { timeout: 60_000 }, async () => {
  clearRepoMapCache();
  const ws = tmpWorkspace(files(8));
  const srv = await startMockServer((_b, i) => (i === 0 ? { toolCalls: [{ name: 'write_file', arguments: { path: 'src/fresh.ts', content: 'export function freshlyWritten(a: string): string {\n  return a;\n}\n' } }] } : { content: 'done' }));
  const agent = await Agent.create({ workspace: ws, config: testConfig(srv.url, { permissionMode: 'yolo', agent: { repoMapTokens: 1500, repoMapCache: false } }), mcp: false });
  try {
    await agent.prewarm();
    resetRepoMapCounters();
    await agent.run('add a file');
    await agent.prewarm(); // the chained background refresh
    assert.equal(repoMapCounters.parsed, 1, 'only the new file was parsed');
    const m = await buildRepoMap(ws, { tokens: 1500 });
    assert.match(m.text, /freshlyWritten/);
    assert.equal(repoMapCounters.parsed, 1, 'and the map after that is current without another parse');
  } finally {
    await agent.dispose();
    await srv.close();
  }
});

// ------------------------------------------------------------------------------------------------ F014

const cfgWith = (extra: any = {}) =>
  testConfig('http://127.0.0.1:9/v1', {
    profiles: { small: { model: 'small-model' }, big: { model: 'big-model' }, verify: { model: 'verify-model' } },
    ...extra,
  });

test('F014: every auxiliary role takes routing.<role>, else smallProfile, else the main profile (the verifier and planner never fall back to the small one)', () => {
  const none = cfgWith();
  for (const r of ROLE_TABLE) assert.equal(roleProfile(none, r.role).profile, 'default', `${r.role} without any setting`);
  const small = cfgWith({ smallProfile: 'small' });
  for (const r of ROLE_TABLE) assert.equal(roleProfile(small, r.role).profile, r.small ? 'small' : 'default', `${r.role} with smallProfile`);
  assert.deepEqual([...SMALL_ROLES].sort(), ['approver', 'commit', 'docs', 'explore', 'extract', 'summarizer']);
  // an explicit routing entry wins over smallProfile, per role
  const routed = cfgWith({ smallProfile: 'small', routing: { summarizer: 'big', commit: 'big', docs: 'big', extract: 'big', verifier: 'verify', approver: 'big' } });
  for (const role of ['summarizer', 'commit', 'docs', 'extract', 'approver']) assert.equal(roleProfile(routed, role).profile, 'big', role);
  assert.equal(roleProfile(routed, 'verifier').profile, 'verify');
  assert.equal(roleProfile(routed, 'summarizer').source, 'routing.summarizer');
  assert.equal(roleProfile(small, 'summarizer').source, 'smallProfile');
  // an entry naming a profile that does not exist is ignored, as the agent ignores it
  assert.equal(roleProfile(cfgWith({ smallProfile: 'small', routing: { commit: 'nope' } }), 'commit').profile, 'small');
  assert.equal(roleReport(small).length, ROLE_TABLE.length);
});

test('F014: the agent serves each role with the profile the table names', async () => {
  const cfg = cfgWith({ smallProfile: 'small', routing: { docs: 'big' } });
  const agent = await Agent.create({ workspace: tmpWorkspace({}), config: cfg, mcp: false });
  try {
    const model = (r: string) => agent.llmFor(r as any).profile.model;
    for (const r of ['summarizer', 'explore', 'approver', 'commit', 'extract']) assert.equal(model(r), 'small-model', r);
    assert.equal(model('docs'), 'big-model');
    assert.equal(model('verifier'), 'mock-model');
    assert.equal(model('planner'), 'mock-model');
    for (const r of ROLE_TABLE) if (!['main', 'editor'].includes(r.role)) assert.equal(model(r.role), roleProfile(cfg, r.role).profile === 'default' ? 'mock-model' : cfg.profiles[roleProfile(cfg, r.role).profile]!.model, r.role);
  } finally {
    await agent.dispose();
  }
});

/**
 * F014: for every role, the profile the code really calls is the one roleProfile (what `tug doctor` and VS Code print)
 * reports, also when a setting names a profile that does not exist (typos, removed profiles) at any place in a chain.
 */
test('F014: for every role the profile the code calls equals what roleProfile reports, including missing and typo profiles', async () => {
  const { autoModeConfig, classifierProfile } = await import('../src/core/approver/automode.js');
  const { approverConfig } = await import('../src/core/approver/index.js');
  const { editConfig } = await import('../src/core/edit/config.js');
  const { docsProfileName } = await import('../src/core/docs/llm.js');
  const scenarios: Record<string, any> = {
    'the reviewer probe: approver.profile typo, routing.approver big': { smallProfile: 'small', approver: { profile: 'typo-profile' }, routing: { approver: 'big' } },
    'autoMode.profile typo, approver.profile big': { smallProfile: 'small', autoMode: { profile: 'nope' }, approver: { profile: 'big' } },
    'autoMode.profile valid wins': { smallProfile: 'small', autoMode: { profile: 'verify' }, approver: { profile: 'big' } },
    'smallProfile typo (every small role falls to main)': { smallProfile: 'smol', routing: { commit: 'big' } },
    'a typo in every routing entry, valid smallProfile': { smallProfile: 'small', routing: Object.fromEntries(ROLE_TABLE.filter((r) => r.role !== 'main').map((r) => [r.role, `${r.role}-typo`])) },
    'typos in the first entries of the long chains': { smallProfile: 'small', edit: { applyModel: 'ed-typo' }, docs: { profile: 'docs-typo' }, goal: { verifierModel: 'v-typo' }, routing: { editor: 'big', verifier: 'small', docs: 'nope', explore: 'big' } },
    'routing names the main profile explicitly': { smallProfile: 'small', routing: { approver: 'default', summarizer: 'default', reviewer: 'big' } },
    'nothing set': {},
  };
  for (const [name, extra] of Object.entries(scenarios)) {
    const cfg: any = cfgWith(extra);
    const agent = await Agent.create({ workspace: tmpWorkspace({}), config: cfg, mcp: false });
    try {
      const modelOf = (p: string) => cfg.profiles[p]!.model;
      const reported = (role: string) => roleProfile(cfg, role).profile;
      for (const r of ROLE_TABLE) {
        const want = modelOf(reported(r.role));
        const where = `${name}: ${r.role} (doctor: ${reported(r.role)} via ${roleProfile(cfg, r.role).source})`;
        // the agent's own clients (compaction, auto-memory, explore, planner, commit and docs helpers, web extraction)
        if (r.role === 'main') assert.equal(agent.llm.profile.model, want, where);
        else assert.equal(agent.llmFor(r.role as any).profile.model, want, where);
        if (r.role === 'approver') {
          // both classifiers (auto mode's two stages and the C3 approver) build their client from classifierProfile
          assert.equal(classifierProfile({ config: cfg, smallLlm: agent.smallLlm }).model, want, `${where}: classifier`);
          assert.equal(autoModeConfig(cfg).profile, reported('approver'), `${where}: autoModeConfig`);
          assert.equal(approverConfig(cfg).profile, reported('approver'), `${where}: approverConfig`);
        }
        if (r.role === 'editor') assert.equal(editConfig(cfg).applyModel, roleProfile(cfg, 'editor').source === 'main profile' ? undefined : reported('editor'), `${where}: apply model`);
        if (r.role === 'docs') assert.equal(docsProfileName(cfg), reported('docs'), where);
      }
    } finally {
      await agent.dispose();
    }
  }
  // the probe's exact case: doctor says big, and big is what runs
  const probe = cfgWith(scenarios['the reviewer probe: approver.profile typo, routing.approver big']);
  assert.deepEqual([roleProfile(probe, 'approver').profile, roleProfile(probe, 'approver').source], ['big', 'routing.approver']);
  // routing.verifier may name the small profile explicitly (the verifier never falls back to it by itself)
  const v = cfgWith({ smallProfile: 'small', routing: { verifier: 'small' } });
  assert.deepEqual([roleProfile(v, 'verifier').profile, roleProfile(v, 'verifier').source], ['small', 'routing.verifier']);
  assert.equal(roleProfile(cfgWith({ smallProfile: 'small' }), 'verifier').profile, 'default');
});

test('F014: a role setting that names no configured profile is warned about (doctor, VS Code, agent start), saying what serves the role instead', async () => {
  const { roleWarnings } = await import('../src/core/context/settings.js');
  const cfg: any = cfgWith({ smallProfile: 'small', approver: { profile: 'typo-profile' }, routing: { approver: 'big', commit: 'gone' } });
  const w = roleWarnings(cfg);
  assert.equal(w.length, 2, w.join('\n'));
  assert.match(w.find((x) => x.includes('typo-profile'))!, /^approver\.profile "typo-profile" names no configured profile and is ignored \(approver: big via routing\.approver\)$/);
  assert.match(w.find((x) => x.includes('gone'))!, /routing\.commit "gone" .*commit: small via smallProfile/);
  assert.deepEqual(roleWarnings(cfgWith({ smallProfile: 'small', routing: { commit: 'big' } })), []);
  // a missing smallProfile is reported once, with every role it would have served
  const s = roleWarnings(cfgWith({ smallProfile: 'smol' }));
  assert.equal(s.length, 1);
  assert.match(s[0]!, /^smallProfile "smol" names no configured profile.*summarizer: default via main profile.*approver: default via main profile/);
  assert.match(roleSummary(cfg), /\nwarning: approver\.profile "typo-profile" names no configured profile/);
  const logs: string[] = [];
  const agent = await Agent.create({ workspace: tmpWorkspace({}), config: cfg, mcp: false, ui: { onEvent: (e) => void (e.type === 'notice' && logs.push(`${e.level} ${e.message}`)) } });
  await agent.dispose();
  assert.ok(logs.some((l) => /^warn model roles: approver\.profile "typo-profile"/.test(l)), logs.join('\n'));
});

test('F014: the VS Code status lines show each role with its profile and the setting that chose it', () => {
  const cfg = cfgWith({ smallProfile: 'small', routing: { verifier: 'verify' } });
  const lines = roleLines(cfg);
  assert.ok(!lines.some((l) => l.role === 'main'));
  assert.equal(lines.find((l) => l.role === 'commit')?.model, 'small-model');
  assert.match(roleSummary(cfg), /commit: small \(small-model\) via smallProfile/);
  assert.match(roleSummary(cfg), /verifier: verify \(verify-model\) via routing\.verifier/);
  assert.match(roleSummary(cfg), /planner: default .*via main profile/);
});

/**
 * Every place that makes a model call, and the role it belongs to. A new call site fails this test until it is listed
 * with a role (and, for a routed role, goes through llmFor/roleProfile), so an auxiliary call cannot quietly use the main model.
 */
const CALL_SITES: Record<string, string> = {
  'src/channels/gateway.ts': 'channel: smallProfile (untrusted-message triage), else main',
  'src/cli/slash.ts': 'main: /btw answers from the conversation with the main model on purpose',
  'src/core/agent/agent.ts': 'main + completeAs(role) + completeWith(client, role) + summarizer/planner via llmFor',
  'src/core/agent/compaction.ts': 'summarizer (client passed in: llmFor("summarizer"))',
  'src/core/approver/automode.ts': 'approver (classifierProfile: roleProfile(cfg, "approver"))',
  'src/core/approver/index.ts': 'approver (classifierProfile: roleProfile(cfg, "approver"))',
  'src/core/automation/cascade/controller.ts': 'cascade: smallLlm, else main',
  'src/core/automation/recorder/replay.ts': 'replay: the client the caller gives',
  'src/core/docs/ask.ts': 'docs (docsModel)',
  'src/core/docs/changelog.ts': 'docs (docsModel)',
  'src/core/docs/checks.ts': 'docs (docsModel)',
  'src/core/docs/docstring.ts': 'docs (docsModel)',
  'src/core/docs/judge.ts': 'docs (docsModel)',
  'src/core/docs/llm.ts': 'docs: docs.profile, routing.docs, routing.explore, smallProfile, main',
  'src/core/docs/wiki.ts': 'docs (docsModel)',
  'src/core/edit/applyModel.ts': 'editor (editConfig: roleProfile(cfg, "editor"); off unless a setting names a profile)',
  'src/core/eval/arena.ts': 'judge: the arena judge profile the user names',
  'src/core/memory/memory.ts': 'summarizer (client passed in: llmFor("summarizer"))',
  'src/core/tools/web.ts': 'extract (ctx.llmFor("extract"))',
  'vscode/src/chat.ts': 'image description: the vision profile the user names',
  'vscode/src/coreBridge.ts': 'whatever role the caller names (admitted through the agent)',
  'vscode/src/extension.ts': 'inline edit: the inlineEditProfile the user names',
  'vscode/src/inlineEdit.ts': 'inline edit: the inlineEditProfile the user names',
  'vscode/src/parity.ts': 'commit (roleProfile(cfg, "commit"))',
};
test('F014: every model call site in the code is listed with a role', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) {
        if (rel === 'src/core/llm' || e.name === 'node_modules') continue;
        walk(rel);
      } else if (rel.endsWith('.ts') && !rel.endsWith('.d.ts')) {
        const text = fs.readFileSync(path.join(root, rel), 'utf8');
        const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
        if (/\.(?:complete|stream)\(|admittedComplete\(/.test(code)) found.push(rel);
      }
    }
  };
  walk('src');
  walk('vscode/src');
  assert.deepEqual(found.sort(), Object.keys(CALL_SITES).sort(), 'a model call site was added or removed: list it in CALL_SITES with its role');
});

// ------------------------------------------------------------------------------------------------ F015

const pick = (models: string[], main: string) => suggestSmallModel(models, main)?.id;

test('F015: sizes and families are read from model ids', () => {
  assert.equal(paramsB('llama3.2:3b'), 3);
  assert.equal(paramsB('qwen2.5-coder:0.5b'), 0.5);
  assert.equal(paramsB('mixtral-8x7b-32768'), 56);
  assert.equal(paramsB('meta-llama/Llama-3.3-70B-Instruct'), 70);
  assert.equal(paramsB('qwen3-30b-a3b'), 30, 'the active-parameter tag is not the size');
  assert.equal(paramsB('gpt-4o'), undefined);
  assert.equal(modelFamily('models/gemini-2.5-pro'), 'gemini');
  assert.equal(modelFamily('anthropic/claude-sonnet-4'), 'claude');
  assert.equal(modelFamily('qwen2.5-coder:32b'), 'qwen');
});

test('F015 Ollama: a small model of the same family, not an embedding model, not another family', () => {
  const list = ['llama3.1:70b', 'llama3.1:8b', 'llama3.2:3b', 'llama3.2:1b', 'qwen2.5-coder:32b', 'qwen2.5-coder:7b', 'nomic-embed-text:latest', 'mistral:7b', 'deepseek-r1:70b'];
  assert.equal(pick(list, 'llama3.1:70b'), 'llama3.1:8b', 'same generation and the sturdiest small size');
  assert.equal(pick(list, 'qwen2.5-coder:32b'), 'qwen2.5-coder:7b');
  assert.equal(pick(list, 'deepseek-r1:70b'), undefined, 'no sibling in its family');
  assert.equal(pick(list, 'llama3.2:3b'), undefined, 'a small main model needs no smaller one');
  assert.equal(pick(['llama3.1:70b', 'llama3.1:70b-instruct-q4'], 'llama3.1:70b'), undefined, 'a larger variant is no sibling');
});

test('F015 OpenRouter: provider prefixes and tiers (haiku, mini, flash)', () => {
  const list = ['anthropic/claude-sonnet-4.5', 'anthropic/claude-haiku-4.5', 'anthropic/claude-3.5-haiku', 'openai/gpt-5', 'openai/gpt-5-mini', 'openai/gpt-5-nano', 'openai/text-embedding-3-small', 'google/gemini-2.5-pro', 'google/gemini-2.5-flash', 'google/gemma-3-4b-it:free', 'meta-llama/llama-3.3-70b-instruct', 'meta-llama/llama-3.1-8b-instruct', 'meta-llama/llama-3.2-3b-instruct:free', 'mistralai/mistral-large', 'mistralai/mistral-small-3.2-24b-instruct'];
  assert.equal(pick(list, 'anthropic/claude-sonnet-4.5'), 'anthropic/claude-haiku-4.5', 'same generation first');
  assert.equal(pick(list, 'openai/gpt-5'), 'openai/gpt-5-mini', 'mini over nano');
  assert.equal(pick(list, 'google/gemini-2.5-pro'), 'google/gemini-2.5-flash');
  assert.equal(pick(list, 'meta-llama/llama-3.3-70b-instruct'), 'meta-llama/llama-3.1-8b-instruct');
  assert.equal(pick(list, 'mistralai/mistral-large'), 'mistralai/mistral-small-3.2-24b-instruct', 'a name with "small" counts');
});

test('F015 vLLM: a server that lists one model has nothing to suggest', () => {
  assert.equal(pick(['Qwen/Qwen2.5-Coder-32B-Instruct'], 'Qwen/Qwen2.5-Coder-32B-Instruct'), undefined);
  assert.equal(pick(['meta-llama/Llama-3.3-70B-Instruct', 'meta-llama/Llama-3.1-8B-Instruct'], 'meta-llama/Llama-3.3-70B-Instruct'), 'meta-llama/Llama-3.1-8B-Instruct', 'a vLLM with two served models');
  assert.equal(pick([], 'x'), undefined);
  assert.equal(pick(['a', 'b'], ''), undefined);
});

test('F015 OpenAI: mini of the same line, never an embedding, audio, image or other-family model', () => {
  const list = ['gpt-4o', 'gpt-4o-mini', 'gpt-4o-audio-preview', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'o3', 'o3-mini', 'text-embedding-3-small', 'whisper-1', 'dall-e-3', 'gpt-image-1', 'gpt-4o-realtime-preview', 'gpt-4o-mini-transcribe', 'omni-moderation-latest'];
  assert.equal(pick(list, 'gpt-4o'), 'gpt-4o-mini');
  assert.equal(pick(list, 'gpt-4.1'), 'gpt-4.1-mini');
  assert.equal(pick(list, 'o3'), 'o3-mini');
  assert.equal(pick(list, 'gpt-4o-mini'), undefined);
});

test('F015 Gemini: flash of the same line, models/ prefix kept, embeddings and other families skipped', () => {
  const list = ['models/gemini-2.5-pro', 'models/gemini-2.5-flash', 'models/gemini-2.5-flash-lite', 'models/gemini-2.0-flash', 'models/gemini-embedding-001', 'models/text-embedding-004', 'models/gemma-3-4b-it', 'models/imagen-4.0-generate-001'];
  assert.equal(pick(list, 'models/gemini-2.5-pro'), 'models/gemini-2.5-flash');
  assert.equal(pick(list.filter((m) => !m.includes('2.5-flash')), 'models/gemini-2.5-pro'), 'models/gemini-2.0-flash');
});

test('F015 Groq: the 8B instant model for the 70B versatile one', () => {
  const list = ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant', 'gemma2-9b-it', 'mixtral-8x7b-32768', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b', 'whisper-large-v3', 'meta-llama/llama-guard-4-12b', 'qwen/qwen3-32b'];
  assert.equal(pick(list, 'llama-3.3-70b-versatile'), 'llama-3.1-8b-instant');
  assert.equal(pick(list, 'qwen/qwen3-32b'), undefined);
  assert.equal(pick(list, 'openai/gpt-oss-120b'), undefined, '20B is not small');
});

test('F015: the suggestion carries a one-line reason, and accepts ModelInfo objects', () => {
  const s = suggestSmallModel([{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }], 'gpt-4o');
  assert.equal(s?.id, 'gpt-4o-mini');
  assert.match(s!.reason, /mini model of the gpt family/);
  assert.match(suggestSmallModel(['llama3.1:70b', 'llama3.1:8b'], 'llama3.1:70b')!.reason, /8B parameters, same llama family/);
});
