/**
 * v1.8 F017-F019: desktop control, the chat gateway and the arena are experimental and off by default; a project
 * can't enable them; a user can; an existing user keeps what they used, with a one-time notice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { defaultConfig, loadConfig } from '../src/core/config.js';
import { experimentalOffLine, takeExperimentalNotices } from '../src/core/experimental.js';
import { getCliCommand, getSlashCommand } from '../src/core/commands.js';
import { providerTools } from '../src/core/tools/registry.js';
import '../src/core/tools/providers.js';
import '../src/channels/cli.js';
import '../src/core/eval/commands.js';
import '../src/core/automation/desktop/index.js';
import '../src/core/automation/desktop/commands.js';
import { ChannelGateway } from '../src/channels/gateway.js';
import { experimentalContextKeys, experimentalRefusal } from '../vscode/src/experimentalContext.js';
import { testConfig, tmpWorkspace } from './helpers.js';

function withHome<T>(userConfig: unknown, fn: (home: string) => T, files: Record<string, string> = {}): T {
  const home = fs.mkdtempSync(path.join(tmpWorkspace(), 'home-'));
  if (userConfig !== undefined) fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify(userConfig));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), body);
  }
  const prev = process.env.TUG_HOME;
  process.env.TUG_HOME = home;
  try {
    return fn(home);
  } finally {
    if (prev === undefined) delete process.env.TUG_HOME;
    else process.env.TUG_HOME = prev;
  }
}

const OFF_LINES = {
  desktop: 'Desktop control is experimental and off. Enable it with "experimental": { "desktop": true } in ~/.tugline/config.json.',
  gateway: 'The chat gateway is experimental and off. Enable it with "experimental": { "gateway": true } in ~/.tugline/config.json.',
  arena: 'The arena is experimental and off. Enable it with "experimental": { "arena": true } in ~/.tugline/config.json.',
};

test('F017 experimental features are off by default and the line names the key', () => {
  assert.deepEqual(defaultConfig().experimental, { desktop: false, gateway: false, arena: false });
  for (const k of ['desktop', 'gateway', 'arena'] as const) assert.equal(experimentalOffLine(k), OFF_LINES[k]);
});

test('F018 off by default: no desktop tool is offered to the model, even with desktop.enabled', async () => {
  const cfg = testConfig('http://127.0.0.1:9/v1', { desktop: { enabled: true } });
  const env = { workspace: process.cwd(), homeDir: cfg.homeDir, depth: 0 };
  assert.ok(!(await providerTools(cfg, env)).some((t) => t.name.startsWith('desktop_')));
  const on = testConfig('http://127.0.0.1:9/v1', { desktop: { enabled: true }, experimental: { desktop: true } });
  assert.ok((await providerTools(on, env)).some((t) => t.name === 'desktop_act'));
});

test('F018 off by default: desktop, channels and arena commands print one line and exit 2', async () => {
  const cfg = testConfig('http://127.0.0.1:9/v1');
  const cases: [string, string[], keyof typeof OFF_LINES][] = [
    ['desktop-sandbox', ['status'], 'desktop'],
    ['desktop-replay', ['somewhere'], 'desktop'],
    ['channels', ['list'], 'gateway'],
    ['channels', ['start'], 'gateway'],
    ['arena', ['--models', 'a,b', 'do it'], 'arena'],
    ['arena', ['list'], 'arena'],
  ];
  for (const [name, argv, key] of cases) {
    const out: string[] = [];
    const code = await getCliCommand(name)!.run(argv, { config: cfg, workspace: process.cwd(), write: (t) => out.push(t) });
    assert.equal(code, 2, `${name} ${argv.join(' ')}`);
    assert.deepEqual(out.map((l) => l.trim()), [OFF_LINES[key]]);
  }
  for (const [name, key] of [['desktop', 'desktop'], ['arena', 'arena']] as const) {
    const out: string[] = [];
    await getSlashCommand(name)!.run('', { agent: undefined, config: cfg, workspace: process.cwd(), write: (t) => out.push(t), surface: 'cli' });
    assert.deepEqual(out.map((l) => l.trim()), [OFF_LINES[key]]);
  }
  // the kill switch is not gated
  const stop: string[] = [];
  await getSlashCommand('desktop')!.run('resume', { agent: undefined, config: cfg, workspace: process.cwd(), write: (t) => stop.push(t), surface: 'cli' });
  assert.match(stop.join(''), /automation allowed again/);
  // and no gateway can be built while the feature is off (Telegram, Slack and webhook entry points all need one)
  assert.throws(() => new ChannelGateway({ config: cfg, workspace: process.cwd(), adapters: {}, secrets: [] } as any), /experimental and off/);
});

test('F018 the real `tug` binary: tug arena / tug channels print the line on stdout and exit 2', async () => {
  const home = fs.mkdtempSync(path.join(tmpWorkspace(), 'home-'));
  const run = (args: string[]) =>
    new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const p = spawn(process.execPath, ['--import', 'tsx', 'src/cli/main.ts', ...args], { cwd: process.cwd(), env: { ...process.env, TUG_HOME: home, TUG_API_KEY: '', OPENAI_API_KEY: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (err += d));
      p.on('close', (code) => resolve({ code, out, err }));
    });
  const a = await run(['arena', 'list']);
  assert.equal(a.code, 2, a.err);
  assert.equal(a.out.trim(), OFF_LINES.arena);
  const c = await run(['channels', 'list']);
  assert.equal(c.code, 2, c.err);
  assert.equal(c.out.trim(), OFF_LINES.gateway);
});

test('F017 a project config can not enable them, even trusted and with sandbox.trustProjectConfig', () => {
  withHome({}, () => {
    const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ experimental: { desktop: true, gateway: true, arena: true }, desktop: { enabled: true } }) });
    const plain = loadConfig({ workspace: ws, trusted: true });
    assert.deepEqual(plain.experimental, { desktop: false, gateway: false, arena: false });
    assert.ok(plain.trust!.ignored.concat(plain.trust!.clamped ?? []).some((m) => /experimental/.test(m)));
    const loose = loadConfig({ workspace: ws, trusted: true, overrides: { sandbox: { trustProjectConfig: [ws] } } });
    assert.deepEqual(loose.experimental, { desktop: false, gateway: false, arena: false });
    assert.ok((loose.trust!.ignored.concat(loose.trust!.clamped ?? [])).some((m) => /experimental/.test(m)));
    const untrusted = loadConfig({ workspace: ws, trusted: false });
    assert.deepEqual(untrusted.experimental, { desktop: false, gateway: false, arena: false });
  });
});

test('F017 the user config can enable them one by one', () => {
  withHome({ experimental: { arena: true } }, () => {
    const cfg = loadConfig({ workspace: tmpWorkspace(), trusted: true });
    assert.deepEqual(cfg.experimental, { desktop: false, gateway: false, arena: true });
    assert.equal(cfg.experimentalMigrated, undefined);
  });
});

test('F019 a user who already enabled desktop control keeps it and is told once', () => {
  withHome({ desktop: { enabled: true } }, (home) => {
    const cfg = loadConfig({ workspace: tmpWorkspace(), trusted: true });
    assert.equal(cfg.experimental!.desktop, true);
    assert.equal(cfg.experimental!.gateway, false);
    const first = takeExperimentalNotices(cfg);
    assert.equal(first.length, 1);
    assert.match(first[0], /Desktop control is now experimental/);
    assert.match(first[0], /"experimental": \{ "desktop": true \}/);
    assert.deepEqual(takeExperimentalNotices(cfg), [], 'shown once');
    assert.deepEqual(takeExperimentalNotices(loadConfig({ workspace: tmpWorkspace(), trusted: true })), [], 'and not again in a later run');
    assert.ok(fs.existsSync(path.join(home, 'experimental-notice.json')));
  });
});

test('F019 an existing gateway (enabled channel or pairing) and earlier arena runs count as opted in; an explicit false wins', () => {
  withHome({ channels: { telegram: { enabled: true } } }, () => {
    assert.equal(loadConfig({ workspace: tmpWorkspace(), trusted: true }).experimental!.gateway, true);
  });
  withHome({}, () => {
    const cfg = loadConfig({ workspace: tmpWorkspace(), trusted: true });
    assert.equal(cfg.experimental!.gateway, true);
    assert.equal(cfg.experimental!.arena, true);
    assert.equal(takeExperimentalNotices(cfg).length, 2);
  }, { 'channels/pairing.json': '{}', 'arena/runs/r1.json': '{}' });
  withHome({ desktop: { enabled: true }, experimental: { desktop: false } }, () => {
    const cfg = loadConfig({ workspace: tmpWorkspace(), trusted: true });
    assert.equal(cfg.experimental!.desktop, false);
    assert.deepEqual(takeExperimentalNotices(cfg), []);
  });
  // a project can not fake a legacy opt-in
  withHome({}, () => {
    const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ desktop: { enabled: true }, channels: { telegram: { enabled: true } } }) });
    assert.deepEqual(loadConfig({ workspace: ws, trusted: true }).experimental, { desktop: false, gateway: false, arena: false });
  });
});

test('F018 VS Code: the arena entries sit behind the tugline.experimental.arena context key', () => {
  assert.deepEqual(experimentalContextKeys(defaultConfig()), { 'tugline.experimental.desktop': false, 'tugline.experimental.gateway': false, 'tugline.experimental.arena': false });
  assert.equal(experimentalContextKeys({ experimental: { arena: true } })['tugline.experimental.arena'], true);
  assert.equal(experimentalRefusal(defaultConfig(), 'arena'), OFF_LINES.arena);
  assert.equal(experimentalRefusal({ experimental: { arena: true } }, 'arena'), undefined);
  const pkg = JSON.parse(fs.readFileSync('vscode/package.json', 'utf8'));
  const menus = pkg.contributes.menus;
  const arenaMenus = Object.values(menus).flat().filter((m: any) => m.command === 'tugline.arena.open') as any[];
  assert.ok(arenaMenus.length >= 2, 'view title and command palette entries');
  for (const m of arenaMenus) assert.match(m.when, /tugline\.experimental\.arena/);
});
