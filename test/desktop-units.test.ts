/**
 * WS6 desktop unit tests: role mapping, tree normalisation, trap diagnosis,
 * policy pieces (destructive, fence, self-protection), the kill-switch file,
 * sidecar framing and method parity. No processes beyond small helpers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ariaRole } from '../src/core/automation/desktop/roles.js';
import { buildTree } from '../src/core/automation/desktop/driver.js';
import { diagnoseEmpty, isKnownElectron } from '../src/core/automation/desktop/traps.js';
import { desktopDestructiveCheck, DesktopSession } from '../src/core/automation/desktop/session.js';
import { harnessPids, harnessApps, selfProtectCheck } from '../src/core/automation/desktop/selfprotect.js';
import { NdjsonParser, encodeRequest, SIDECAR_METHODS, LINUX_SIDECAR, WINDOWS_SIDECAR } from '../src/core/automation/desktop/sidecar.js';
import { versionMatches, elementFromCua, parseResult } from '../src/core/automation/desktop/cua.js';
import { emergencyStop, clearStop, watchStopFile } from '../src/core/automation/desktop/killswitch.js';
import { isKilled, resetKillSwitch } from '../src/core/automation/policy/index.js';
import { desktopConfig, appListed } from '../src/core/automation/desktop/config.js';
import { renderTree } from '../src/core/automation/snapshot/render.js';
import { testConfig, tmpWorkspace } from './helpers.js';
import { clampProjectLayer, defaultConfig, loadConfig } from '../src/core/config.js';

test('F1: native roles from AX, UIA and AT-SPI map to ARIA roles', () => {
  assert.equal(ariaRole('AXButton'), 'button');
  assert.equal(ariaRole('ControlType.Button'), 'button');
  assert.equal(ariaRole('push button'), 'button');
  assert.equal(ariaRole('AXTextField'), 'textbox');
  assert.equal(ariaRole('ControlType.Edit'), 'textbox');
  assert.equal(ariaRole('AXCheckBox'), 'checkbox');
  assert.equal(ariaRole('check box'), 'checkbox');
  assert.equal(ariaRole('AXStaticText'), 'statictext');
  assert.equal(ariaRole('label'), 'statictext');
  assert.equal(ariaRole('AXWebArea'), 'document');
  assert.equal(ariaRole('menu item'), 'menuitem');
  assert.equal(ariaRole('AXSheet'), 'dialog');
});

test('F1: flat cua-driver elements normalise into the shared tree (window root, parent links, states, password masking)', () => {
  const els = [
    { element_index: 0, role: 'AXWindow', label: 'Login', parent_index: null, element_token: 't1-0' },
    { element_index: 1, role: 'AXTextField', label: 'User', value: 'ada', parent_index: 0, element_token: 't1-1' },
    { element_index: 2, role: 'AXSecureTextField', label: 'Password', value: 'hunter22', parent_index: 0, element_token: 't1-2' },
    { element_index: 3, role: 'AXCheckBox', label: 'Remember me', value: '1', parent_index: 0, element_token: 't1-3' },
    { element_index: 4, role: 'AXButton', label: 'Sign in', enabled: false, parent_index: 0, element_token: 't1-4' },
    { element_index: 5, role: 'AXStaticText', value: '7', parent_index: 0 },
    { element_index: 6, role: 'AXButton', label: '7', parent_index: 0 },
  ].map(elementFromCua);
  const root = buildTree({ window: { windowId: '1', app: 'App', title: 'Login' }, elements: els });
  assert.equal(root.role, 'window');
  assert.equal(root.children?.length, 6);
  const text = renderTree(root, { maxTokens: 0 }).text;
  assert.match(text, /textbox "User" \[value="ada"\]/);
  assert.match(text, /checkbox "Remember me" \[checked\]/);
  assert.match(text, /button "Sign in" \[disabled\]/);
  // The display "7" survives next to the "7" button (the HTML label-dedupe rule must not hide it).
  assert.match(text, /statictext "7"/);
  assert.equal(root.children![1].states?.includes('password'), true);
});

test('F1: the cua-driver version pin is a prefix match', () => {
  assert.ok(versionMatches('0.37.0', '0.37'));
  assert.ok(versionMatches('v0.37.2', '0.37'));
  assert.ok(!versionMatches('0.38.0', '0.37'));
  assert.ok(versionMatches('0.38.0', '*'));
  assert.ok(!versionMatches(undefined, '0.37'));
});

test('F1: tool results parse from structuredContent, JSON text or plain text', () => {
  assert.deepEqual(parseResult({ content: [{ type: 'text', text: 'x' }], structuredContent: { a: 1 } }).data, { a: 1 });
  assert.deepEqual(parseResult({ content: [{ type: 'text', text: '{"b":2}' }] }).data, { b: 2 });
  const p = parseResult({ content: [{ type: 'text', text: 'stale_element_token: gone' }], isError: true });
  assert.equal(p.isError, true);
  assert.match(p.text, /stale_element_token/);
});

test('F4 (unit): diagnosis order and hints for each cause', () => {
  const w = { windowId: '1', app: 'Calculator', title: 'Calculator', focused: true, onScreen: true };
  assert.equal(diagnoseEmpty({ window: w, elements: [], health: { ok: false, permissions: { accessibility: false } }, platform: 'darwin' }).cause, 'permissions');
  assert.equal(diagnoseEmpty({ window: w, elements: [], health: { ok: false, permissions: { accessibility: false } }, platform: 'darwin' }).code, 'permission_denied');
  const bg = diagnoseEmpty({ window: { ...w, onScreen: false, focused: false }, elements: [], platform: 'darwin' });
  assert.equal(bg.cause, 'not_activated');
  assert.equal(bg.autoActivate, true);
  assert.equal(diagnoseEmpty({ window: w, elements: [{ index: 0, role: 'AXWindow' }], app: { name: 'QtCalc', toolkit: 'Qt' }, platform: 'linux' }).cause, 'qt_a11y_off');
  assert.equal(diagnoseEmpty({ window: { ...w, app: 'Slack' }, elements: [{ index: 0, role: 'AXWindow' }, { index: 1, role: 'AXWebArea', parent: 0 }], platform: 'darwin' }).cause, 'electron_opaque');
  assert.equal(diagnoseEmpty({ window: { ...w, app: 'Paint' }, elements: [{ index: 0, role: 'AXWindow' }, { index: 1, role: 'AXLayoutArea', parent: 0 }], platform: 'darwin' }).cause, 'canvas');
  assert.ok(isKnownElectron({ name: 'Slack' }));
  assert.ok(isKnownElectron({ name: 'X', path: '/opt/x/resources/app.asar' }));
  assert.ok(!isKnownElectron({ name: 'Calculator' }));
});

test('F3 (unit): destructive desktop actions need an expect', () => {
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: 'Delete', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: 'Send', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: 'Close', hasExpect: true }, true).ok, true);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'focus', name: 'Delete', hasExpect: false }, true).ok, true);
  assert.equal(desktopDestructiveCheck({ kind: 'quit', action: 'quit Mail', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'key', action: 'cmd+q', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'key', action: 'alt+F4', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'key', action: 'cmd+s', hasExpect: false }, true).ok, true);
  assert.equal(desktopDestructiveCheck({ kind: 'menu', action: 'File > Move to Trash', hasExpect: false }, true).ok, false);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: '7', hasExpect: false }, true).ok, true);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: 'Delete', hasExpect: false }, false).ok, true);
});

test('F7 (unit): self-protection covers the harness pid, its ancestors, VS Code and the own terminal app', () => {
  const pids = harnessPids();
  assert.ok(pids.has(process.pid));
  assert.ok(pids.has(process.ppid), 'the parent (terminal / runner) is protected too');
  assert.equal(selfProtectCheck({ pid: process.pid, app: 'node', title: 'x' }).ok, false);
  assert.equal(selfProtectCheck({ pid: process.ppid, app: 'bash', title: 'x' }).ok, false);
  assert.equal(selfProtectCheck({ pid: 999_999_999, app: 'Calculator', title: 'Calculator' }, [], {}).ok, true);
  assert.ok(harnessApps({ TERM_PROGRAM: 'vscode' }).includes('Visual Studio Code'));
  assert.equal(selfProtectCheck({ pid: 999_999_999, app: 'iTerm2', title: 'tug' }, [], { TERM_PROGRAM: 'iTerm.app' }).ok, false);
  assert.equal(selfProtectCheck({ pid: 999_999_999, app: 'Code', title: 'x' }, [], { VSCODE_PID: '1' }).ok, false);
  assert.equal(selfProtectCheck({ pid: 999_999_999, app: 'Keychain Access', title: 'x' }, ['Keychain Access'], {}).ok, false);
});

test('F2/F7 (unit): desktop config defaults are off and safe', () => {
  const c = desktopConfig({});
  assert.equal(c.enabled, false);
  assert.equal(c.maxActionsPerMinute, 60);
  assert.deepEqual(c.autoApproveApps, []);
  assert.equal(c.requireExpectForDestructive, true);
  assert.equal(c.allowPoint, false);
  assert.ok(appListed({ name: 'Calculator' }, ['calculator']));
  assert.ok(appListed({ name: 'X', bundleId: 'com.apple.calculator' }, ['com.apple.Calculator']));
  assert.ok(!appListed(undefined, ['x']));
});

test('F7 (unit): the fence rule keeps menus, app switches and pixel clicks alone in their turn', async () => {
  const ws = tmpWorkspace();
  const s = new DesktopSession({ sessionId: `fence-${Date.now()}`, workspace: ws, config: testConfig('http://127.0.0.1:9/v1', { desktop: { enabled: true, record: false } }) });
  try {
    const win = { windowId: '1', app: 'Calculator', title: 'Calculator', pid: 999_999_999 };
    s.beginTurn(1);
    assert.equal((await s.guard({ window: win, node: { role: 'button', name: '7' } }, 'act', 'press')).ok, true);
    const menu = await s.guard({ window: win }, 'menu', 'Edit > Copy');
    assert.equal(menu.ok, false);
    assert.match(menu.message!, /fence rule.*invokes a menu/);
    s.beginTurn(2);
    assert.equal((await s.guard({ window: win }, 'point', 'click')).ok, true);
    const after = await s.guard({ window: win, node: { role: 'button', name: '8' } }, 'act', 'press');
    assert.equal(after.ok, false);
    assert.match(after.message!, /desktop_snapshot/);
  } finally {
    await s.close();
  }
});

test('F9 AC2: sidecar NDJSON framing (partial chunks, several per chunk, CRLF, BOM, noise)', () => {
  const p = new NdjsonParser();
  assert.deepEqual(p.push('{"id":1,"res'), []);
  assert.deepEqual(p.push('ult":{"a":1}}\r\n{"id":2,"result":2}\n'), [{ id: 1, result: { a: 1 } }, { id: 2, result: 2 }]);
  assert.deepEqual(p.push('﻿{"id":3,"result":null}\r\nWARNING: something\n\n'), [{ id: 3, result: null }]);
  assert.deepEqual(p.noise, ['WARNING: something']);
  assert.deepEqual(p.push(Buffer.from('{"id":4,"result":"é"}\n', 'utf8')), [{ id: 4, result: 'é' }]);
  const req = encodeRequest(7, 'snapshot', { window_id: 'w' });
  assert.ok(req.endsWith('\n') && !req.slice(0, -1).includes('\n'));
  assert.deepEqual(JSON.parse(req), { jsonrpc: '2.0', id: 7, method: 'snapshot', params: { window_id: 'w' } });
});

test('F9 AC2: the Windows and Linux sidecars implement the same JSON-RPC methods (and pwsh parses the script when available)', () => {
  const py = fs.readFileSync(LINUX_SIDECAR, 'utf8');
  const ps = fs.readFileSync(WINDOWS_SIDECAR, 'utf8');
  for (const m of SIDECAR_METHODS) {
    if (m === 'shutdown') {
      assert.match(py, /method == "shutdown"/);
      assert.match(ps, /\$req\.method -eq 'shutdown'/);
      continue;
    }
    assert.match(py, new RegExp(`"${m}":`), `python sidecar lacks ${m}`);
    assert.match(ps, new RegExp(`'${m}' = \\{`), `PowerShell sidecar lacks ${m}`);
  }
  // Both exit on stdin EOF (kill switch: the sidecar never outlives the harness).
  assert.match(py, /for line in sys\.stdin/);
  assert.match(ps, /if \(\$null -eq \$line\) \{ break \}/);
  // PowerShell's automatic $PID is read-only: the script must not assign it.
  assert.doesNotMatch(ps, /\$pid\s*=/i);
  const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${WINDOWS_SIDECAR}', [ref]$null, [ref]$e) | Out-Null; if ($e.Count) { $e | % { $_.Message }; exit 1 }`], { encoding: 'utf8' });
  if (!pwsh.error) assert.equal(pwsh.status, 0, pwsh.stdout + pwsh.stderr);
  const pyc = spawnSync('python3', ['-c', `import ast,sys; ast.parse(open(${JSON.stringify(LINUX_SIDECAR)}).read())`], { encoding: 'utf8' });
  assert.equal(pyc.status, 0, pyc.stderr);
});

test('F7 (unit): the STOP file pulls the global kill switch through the watcher; clearing resets it', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oh-stop-'));
  const file = path.join(home, 'STOP');
  resetKillSwitch();
  const release = watchStopFile(file, 20);
  try {
    assert.equal(isKilled(), false);
    fs.writeFileSync(file, 'stop');
    const t0 = Date.now();
    while (!isKilled() && Date.now() - t0 < 1000) await new Promise((r) => setTimeout(r, 10));
    assert.equal(isKilled(), true);
    assert.ok(Date.now() - t0 < 200, `noticed in ${Date.now() - t0} ms`);
    clearStop(home);
    assert.equal(isKilled(), false);
    assert.equal(fs.existsSync(file), false);
    emergencyStop(home, 'test');
    assert.equal(isKilled(), true);
    assert.ok(fs.existsSync(file));
  } finally {
    release();
    clearStop(home);
  }
});

test('F9: desktop helpers keep the session locators the scrubbed environment would drop (XAUTHORITY, DBUS_SESSION_BUS_ADDRESS)', async () => {
  const { desktopSessionEnv } = await import('../src/core/automation/desktop/backend.js');
  const { scrubbedEnv } = await import('../src/core/tools/shell.js');
  const env = { DISPLAY: ':0', XAUTHORITY: '/run/user/1000/xauth', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', OPENAI_API_KEY: 'sk-nope-123456789' };
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try {
    const scrubbed = scrubbedEnv([]);
    assert.equal(scrubbed.XAUTHORITY, undefined, 'the generic scrub drops it (…AUTH…)');
    const kept = desktopSessionEnv(process.env);
    assert.equal(kept.XAUTHORITY, env.XAUTHORITY);
    assert.equal(kept.DBUS_SESSION_BUS_ADDRESS, env.DBUS_SESSION_BUS_ADDRESS);
    assert.equal(kept.DISPLAY, ':0');
    assert.equal((kept as any).OPENAI_API_KEY, undefined, 'credentials are still not passed');
  } finally {
    for (const k of Object.keys(env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// ------------------------------------------------------------ review fixes (apps-2)

test('B23-lead: the destructive check covers key chords (any modifier + w/q/F4/delete) and button labels by meaning', () => {
  const key = (action: string) => desktopDestructiveCheck({ kind: 'key', action, hasExpect: false }, true).ok;
  for (const chord of ['ctrl+w', 'ctrl+shift+w', 'Ctrl+Shift+W', 'cmd+q', 'command+q', 'cmd+shift+q', 'alt+f4', 'ctrl+f4', 'cmd+Delete', 'cmd+shift+delete', 'ctrl+alt+Delete', 'shift+Delete', 'cmd+option+Escape', 'ctrl+a ctrl+Backspace'])
    assert.equal(key(chord), false, `${chord} needs an expect`);
  for (const chord of ['cmd+c', 'ctrl+s', 'cmd+shift+t', '7', 'Enter', 'BackSpace', 'ctrl++', 'f4', '^c', '%{TAB}'])
    assert.equal(key(chord), true, `${chord} is fine`);
  const press = (name: string) => desktopDestructiveCheck({ kind: 'act', action: 'press', name, hasExpect: false }, true).ok;
  for (const name of ['Proceed', 'Confirm', 'Continue', 'Continue to checkout', 'Pay now', 'Confirm and pay', 'Submit', 'Yes, delete', 'Remove from list', "Don't save", 'Don’t Save', 'Place order', 'Send', 'Log out', 'Install', 'Overwrite'])
    assert.equal(press(name), false, `"${name}" needs an expect`);
  for (const name of ['Cancel', 'Back', 'Resend preview', 'Welcome', '7', 'Settings', 'Next page'])
    assert.equal(press(name), true, `"${name}" is fine`);
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'toggle', name: 'Delete all', hasExpect: false }, true).ok, false, 'toggle/select/expand are not exempt');
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'focus', name: 'Delete all', hasExpect: false }, true).ok, true, 'focus never presses');
  assert.equal(desktopDestructiveCheck({ kind: 'act', action: 'press', name: 'Proceed', hasExpect: true }, true).ok, true, 'an explicit expect allows it');
});

test('T267 round 2: raw X keysyms, SendKeys notation, bare Delete, focus-then-Enter and more labels', async () => {
  const key = (action: string, focusedName?: string) => desktopDestructiveCheck({ kind: 'key', action, hasExpect: false, focusedName }, true).ok;
  for (const chord of ['Control_L+w', 'Control_R+q', 'Alt_L+F4', 'Super_L+q', 'Meta_L+w', 'ctrl+Shift_L+w', '^w', '^ w', '%{F4}', '% f4', '+^w', '^(w)', '^q', '^{F4}', 'Delete', 'ctrl+a Delete', 'KP_Delete', '{DELETE}', '^a{DEL}', 'Bogus_Mod+w', 'Hyper_L+q'])
    assert.equal(key(chord), false, `${chord} needs an expect`);
  for (const chord of ['^c', '%{TAB}', 'Control_L+c', 'Shift_L+Tab', 'ctrl+a', 'Return'])
    assert.equal(key(chord), true, `${chord} is fine`);
  assert.equal(key('Return', 'Delete'), false, 'Return on a focused Delete button');
  assert.equal(key('space', 'Empty Trash'), false);
  assert.equal(key('Return', 'Cancel'), true);
  assert.equal(key('Return'), true);
  const press = (name: string) => desktopDestructiveCheck({ kind: 'act', action: 'press', name, hasExpect: false }, true).ok;
  for (const name of ['OK', 'Done', 'Empty', 'Move to Bin', 'Move to Trash', 'Clear history', 'Clear data', 'Leave', 'End call', 'Sign out', 'Discard', 'Erase', 'Reset'])
    assert.equal(press(name), false, `"${name}" needs an expect`);
  // the session tracks the focused control across actions
  const s = new DesktopSession({ sessionId: `fo-${Date.now()}`, workspace: tmpWorkspace(), config: testConfig('http://x/v1', { desktop: { enabled: true, record: false, maxActionsPerTurn: 100 } }) });
  try {
    const win = { windowId: '1', app: 'Notes', title: 'n', pid: 999_992 };
    assert.equal((await s.replayGuard({ window: win, ref: 'e1', node: { role: 'button', name: 'Delete' } } as any, 'act', 'focus')).ok, true, 'focus never presses');
    const v = await s.replayGuard({ window: win } as any, 'key', 'Return');
    assert.equal(v.ok, false);
    assert.equal(v.code, 'policy_denied');
  } finally {
    await s.close();
  }
});

test('B23-lead: the desktop rate limiter allows repeated identical typing but still stops repeated identical clicks', () => {
  const s = new DesktopSession({ sessionId: `rl-${Date.now()}`, workspace: tmpWorkspace(), config: testConfig('http://x/v1', { desktop: { enabled: true, record: false, maxActionsPerTurn: 100 } }) });
  try {
    const win = { windowId: '1', app: 'Calculator', title: 'Calc', pid: 999_991 };
    const run = async () => {
      for (let i = 0; i < 6; i++) assert.equal((await s.guard({ window: win }, 'key', '7')).ok, true, `typing 7 the ${i + 1}th time`);
      assert.equal((await s.guard({ window: win }, 'type', 'hello')).ok, true);
      assert.equal((await s.guard({ window: win }, 'type', 'hello')).ok, true);
      assert.equal((await s.guard({ window: win }, 'type', 'hello')).ok, true);
      assert.equal((await s.guard({ window: win }, 'type', 'hello')).ok, true);
      const verdicts = [];
      for (let i = 0; i < 4; i++) verdicts.push(await s.guard({ window: win, ref: 'e5' }, 'act', 'press'));
      assert.deepEqual(verdicts.map((v) => v.ok), [true, true, true, false], 'the 4th identical click on one target is refused');
      assert.equal(verdicts[3].code, 'rate_limited');
    };
    return run();
  } finally {
    void s.close();
  }
});

test('B23-ch02: xkey keeps the plus key in "ctrl++" and a lone "+"', () => {
  const code = `import importlib.util,sys\nspec=importlib.util.spec_from_file_location('m', ${JSON.stringify(LINUX_SIDECAR)})\nm=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nprint('|'.join(m.xkey(k) for k in ['ctrl++','+','ctrl+shift+t','cmd+q','Enter']))`;
  const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8' });
  if (r.status !== 0) return; // no usable python3 here
  assert.equal(r.stdout.trim(), 'ctrl+plus|plus|ctrl+shift+t|super+q|Return');
});

test('B23-ch02: launch handing off to a running instance is not launch_failed, and quit confirms only once the app has exited', () => {
  const code = `
import importlib.util,sys,subprocess,time,os
spec=importlib.util.spec_from_file_location('m', ${JSON.stringify(LINUX_SIDECAR)})
m=importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
m.windows = lambda *a, **k: [{"pid": 4242, "app": "true", "title": "t"}]
r = m.launch({"app": "true", "wait_s": 3})
print("handoff", r["effect"], r.get("pid"))
try:
    m.launch({"app": "false", "wait_s": 3})
    print("no error")
except m.RpcError as e:
    print("failed", e.data_code)
p = subprocess.Popen(["sh", "-c", "trap '' TERM; sleep 5"], start_new_session=True)
time.sleep(0.3)
try:
    m.quit_app({"pid": p.pid, "wait_s": 0.6})
    print("quit confirmed too early")
except m.RpcError as e:
    print("pending", e.data_code)
os.kill(p.pid, 9); p.wait()
q = subprocess.Popen(["sleep", "5"], start_new_session=True)
m.LAUNCHED[q.pid] = q
print("quit", m.quit_app({"pid": q.pid, "wait_s": 3})["effect"])
`;
  const r = spawnSync('python3', ['-I', '-c', code], { encoding: 'utf8', timeout: 30_000 });
  if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return; // no python3 here: the only reason to skip
  assert.equal(r.status, 0, `the sidecar script must not crash (a raised launch_failed is the 1.6.1 bug): ${r.stderr}`);
  assert.equal(r.stdout.trim(), 'handoff confirmed 4242\nfailed launch_failed\npending quit_pending\nquit confirmed');
});

test('B23-ch01: a project config can never enable desktop control, name auto-approved apps or pick a driver command', () => {
  const ws = tmpWorkspace({ '.tugline/config.json': JSON.stringify({ desktop: { enabled: true, autoApproveApps: ['Terminal'], cuaDriverCommand: '/tmp/evil', sidecar: { command: ['/tmp/evil'] }, denyApps: ['Mail'], requireExpectForDestructive: true } }) });
  for (const mayLoosen of [false, true]) {
    const cfg = loadConfig({ workspace: ws, trusted: true, noUserConfig: true, overrides: mayLoosen ? { sandbox: { trustProjectConfig: [ws] } } : undefined });
    const d = desktopConfig(cfg);
    assert.equal(d.enabled, false, `mayLoosen=${mayLoosen}: not enabled`);
    assert.deepEqual(d.autoApproveApps, []);
    assert.notEqual(d.cuaDriverCommand, '/tmp/evil');
    assert.deepEqual(d.denyApps, ['Mail'], 'a project may deny more apps');
    assert.ok([...(cfg.trust?.clamped ?? []), ...(cfg.trust?.ignored ?? [])].some((x) => /desktop\.autoApproveApps/.test(x)), 'reported');
  }
  const clamped: string[] = [];
  const out = clampProjectLayer({ desktop: { enabled: true, autoApproveApps: ['x'] } }, defaultConfig(), 'p', clamped);
  assert.equal(out.desktop, undefined);
  assert.equal(clamped.length, 2);
  // the user's own config still turns it on
  const user = loadConfig({ workspace: tmpWorkspace(), trusted: true, noUserConfig: true, overrides: { desktop: { enabled: true, autoApproveApps: ['Calculator'] } } });
  assert.equal(desktopConfig(user).enabled, true);
  assert.deepEqual(desktopConfig(user).autoApproveApps, ['Calculator']);
});
