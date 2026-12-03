/**
 * Desktop sessions: one driver per agent session, plus the policy between the
 * model and the driver (research CU §4, §5.6; SPEC F2, F3, F7):
 *
 *   kill switch / STOP file → self-protection (harness pids, own terminal/editor,
 *   desktop.denyApps) → destructive-needs-expect → fence rule (≤2 actions per
 *   turn, menus/launches/pixel clicks alone) → rate limit and loop breaker
 *
 * All of it is code outside the model. Approval (ask unless the app is in
 * desktop.autoApproveApps) happens in the tool layer before the guard runs.
 * Every call is recorded to the trajectory (F8) with semantic keys and the
 * window as `desktop://<app>/<title>`.
 */
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import type { HarnessConfig } from '../../config.js';
import type { AgentEvent } from '../../types.js';
import { SecretVault } from '../../secrets/vault.js';
import { makeMasker } from '../snapshot/mask.js';
import { ActionLimiter, FenceTracker, assertNotKilled, fenceReason, onKill, type FenceTarget, type PolicyVerdict } from '../policy/index.js';
import { TrajectoryRecorder, formatPathStats, pathStats } from '../recorder/trajectory.js';
import type { CascadePath, Expect } from '../types.js';
import { desktopConfig, type DesktopConfig } from './config.js';
import { BackendError, type DesktopBackend, type RawWindow } from './backend.js';
import { CuaDriverBackend } from './cua.js';
import { SidecarBackend, defaultSidecarCommand, sandboxSidecarCommand } from './sidecar.js';
import { ScanActVerifyDriver, type DesktopActResult, type DesktopActionKind, type DesktopGuard, type DesktopTarget } from './driver.js';
import { selfProtectCheck } from './selfprotect.js';
import { stopFileExists, stopFilePath, watchStopFile } from './killswitch.js';
import type { ElectronBridge } from './electron.js';
import type { Region } from '../perception/ocr.js';

export interface DesktopEnv {
  sessionId: string;
  workspace: string;
  config: HarnessConfig;
  emit?: (e: AgentEvent) => void;
  model?: string;
  notice?: (msg: string) => void;
}

/** Test seam: build the backend yourself (e.g. an in-process fake). */
export type BackendFactory = (cfg: DesktopConfig, env: DesktopEnv) => DesktopBackend;
let backendFactory: BackendFactory | undefined;
export function setDesktopBackendFactory(f: BackendFactory | undefined): void {
  backendFactory = f;
}

function onPath(cmd: string): boolean {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd);
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], { stdio: 'ignore', timeout: 3000 });
  return r.status === 0;
}

/** desktop.backend → a backend. auto: cua-driver when installed, else the OS sidecar. */
export function createBackend(cfg: DesktopConfig, platform: NodeJS.Platform = process.platform): DesktopBackend {
  const cua = () => new CuaDriverBackend({ command: cfg.cuaDriverCommand, args: cfg.cuaDriverArgs, versionPin: cfg.cuaDriverVersion, strictVersion: cfg.cuaDriverVersionStrict, timeoutMs: cfg.callTimeoutMs, platform });
  const sidecar = () => {
    const cmd = cfg.sidecar.command ?? defaultSidecarCommand(platform, cfg.sidecar);
    if (!cmd) throw new BackendError(platform === 'linux' ? 'no Python with gi/Atspi found for the Linux sidecar: apt install python3-gi gir1.2-atspi-2.0 at-spi2-core (or set desktop.sidecar.python)' : `no desktop sidecar for ${platform}: install cua-driver (pip install cua-driver) and set desktop.backend = "cua"`, 'unavailable');
    return new SidecarBackend(cmd, { timeoutMs: cfg.callTimeoutMs });
  };
  if (cfg.backend === 'cua') return cua();
  if (cfg.backend === 'sidecar') return sidecar();
  if (cfg.backend === 'sandbox') return new SidecarBackend(sandboxSidecarCommand(cfg.sandbox.container), { name: `sandbox:${cfg.sandbox.container}`, timeoutMs: cfg.callTimeoutMs });
  if (cfg.sidecar.command) return sidecar();
  if (onPath(cfg.cuaDriverCommand)) return cua();
  return sidecar();
}

/**
 * Labels that mean "this commits something": delete/remove/close/quit, sending, paying, confirming, proceeding,
 * replacing, installing, signing out. Matched on whole words of the lower-cased label, so "Confirm and pay",
 * "Proceed", "Continue to checkout" and "Yes, delete" all count, and "Resend"/"Trash can" do not by accident.
 */
const DESTRUCTIVE_NAME = new RegExp(
  '\\b(' +
    [
      'delete', 'remove', 'close', 'quit', 'exit', 'discard', 'erase', 'destroy', 'wipe', 'purge', 'drop', 'uninstall', 'format',
      'empty trash', 'move to trash', 'log ?out', 'sign ?out', 'shut ?down', 'power off', 'restart', 'reboot', 'terminate', 'kill', 'force quit',
      "don'?t save", 'overwrite', 'replace', 'reset', 'revoke', 'disable', 'deactivate', 'unsubscribe', 'cancel (my )?(subscription|order|account)',
      'send', 'submit', 'publish', 'share', 'transfer', 'pay', 'payment', 'purchase', 'buy', 'order', 'checkout', 'check out', 'place order', 'subscribe', 'donate',
      'ok', 'okay', 'done', 'empty', 'move to (the )?(bin|trash|recycle bin)', 'clear (all |browsing |my )?(history|data|cache|cookies|downloads|recent)', 'leave', 'end( the)? (call|meeting|session|chat)', 'hang up', 'erase all',
      'confirm', 'proceed', 'continue', 'yes', 'accept', 'agree', 'authori[sz]e', 'approve', 'allow', 'grant', 'install', 'apply',
    ].join('|') +
    ')\\b',
  'i',
);

const MODIFIER_ALIASES: Record<string, string> = {
  cmd: 'cmd', command: 'cmd', meta: 'cmd', super: 'cmd', win: 'cmd', windows: 'cmd', hyper: 'cmd', mod4: 'cmd',
  ctrl: 'ctrl', control: 'ctrl', primary: 'ctrl',
  alt: 'alt', option: 'alt', opt: 'alt', mod1: 'alt', altgr: 'alt', iso_level3_shift: 'alt',
  shift: 'shift',
  fn: 'fn',
};

/** Normalise a modifier / key name: lower case, X keysym side suffix dropped ("Control_L" -> "control"). */
function keyName(n: string): string {
  const k = n.toLowerCase();
  return /^(control|ctrl|alt|super|meta|shift|hyper|win|windows|cmd|command)_[lr]$/.test(k) ? k.slice(0, -2) : k;
}

interface Chord {
  mods: Set<string>;
  key: string;
  /** a part before the key that is not a known modifier (rejected: asks for an expect) */
  unknownMod?: string;
}

/** "ctrl+shift+w", "Control_L+w", "Alt_L+F4" -> a chord; a trailing "+" is the plus key ("ctrl++"). */
function parseChord(spec: string): Chord {
  const s = spec.replace(/\s+/g, '');
  const parts = s === '+' ? ['+'] : s.endsWith('++') ? [...s.slice(0, -2).split('+').filter(Boolean), '+'] : s.split('+').filter(Boolean);
  const key = parts.length ? keyName(parts[parts.length - 1]) : '';
  const mods = new Set<string>();
  let unknownMod: string | undefined;
  for (const m of parts.slice(0, -1)) {
    const n = MODIFIER_ALIASES[keyName(m)];
    if (n) mods.add(n);
    else unknownMod = m;
  }
  return { mods, key, unknownMod };
}

/** Windows SendKeys notation ("^w", "%{F4}", "+^w", "^(w)", "{DELETE}") -> chords. Whitespace is ignored, as the backend concatenates chords. */
function parseSendKeys(spec: string): Chord[] {
  const out: Chord[] = [];
  const s = spec.replace(/\s+/g, '');
  let mods = new Set<string>();
  let group: Set<string> | undefined;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '^') mods.add('ctrl');
    else if (c === '%') mods.add('alt');
    else if (c === '+') mods.add('shift');
    else if (c === '(') {
      group = new Set(mods);
      mods = new Set();
    } else if (c === ')') {
      group = undefined;
      mods = new Set();
    } else {
      let key = c;
      if (c === '{') {
        const e = s.indexOf('}', i + 1);
        const body = e < 0 ? s.slice(i + 1) : s.slice(i + 1, e);
        i = e < 0 ? s.length : e;
        key = body.split(/\s+/)[0];
      } else if (c === '~') key = 'enter';
      else {
        // a bare key word after modifiers ("% f4", "^delete") is the named key, as the backend's converter reads it
        const w = /^(f\d{1,2}|delete|del|backspace|escape|esc|enter|return|tab|home|end)(?![a-z])/i.exec(s.slice(i));
        if (w) {
          key = w[1];
          i += w[1].length - 1;
        }
      }
      out.push({ mods: new Set([...(group ?? []), ...mods]), key: key.toLowerCase() });
      if (!group) mods = new Set();
    }
  }
  return out;
}

const DELETE_KEYS = ['delete', 'del', 'kp_delete', 'forwarddelete'];

/** Why a key chord is destructive (close/quit/log out/delete-like with a modifier, force quit), or undefined. */
export function destructiveChord(spec: string): string | undefined {
  const chords: { c: Chord; label: string }[] = [];
  if (/[\^%~{]/.test(spec)) for (const c of parseSendKeys(spec)) chords.push({ c, label: spec.trim() });
  // a sequence of chords is separated by spaces: "ctrl+a Delete"; any destructive step counts
  else for (const one of spec.trim().split(/\s+/).filter(Boolean)) chords.push({ c: parseChord(one), label: one });
  for (const { c, label } of chords) {
    const { mods, key } = c;
    const m = (n: string) => mods.has(n);
    const primary = m('cmd') || m('ctrl');
    if (c.unknownMod) return `the shortcut ${label} (unknown modifier "${c.unknownMod}")`;
    if (primary && ['q', 'w', 'f4'].includes(key)) return `the shortcut ${label} (closes or quits)`;
    if (m('alt') && key === 'f4') return `the shortcut ${label} (closes or quits)`;
    if (mods.size > 0 && [...DELETE_KEYS, 'backspace'].includes(key)) return `the shortcut ${label} (deletes)`;
    if (mods.size === 0 && DELETE_KEYS.includes(key)) return `the key ${label} (deletes the selection in a file manager)`;
    if ((key === 'escape' || key === 'esc') && m('cmd') && m('alt')) return `the shortcut ${label} (force quit)`;
  }
  return undefined;
}

/** Return / Enter / space on a focused control presses it. */
const PRESS_KEY = /^(return|enter|kp_enter|space|~|\{enter\}|\{space\})$/i;

/** Destructive desktop actions need an explicit `expect` (S10: verification is mandatory for them). */
export function desktopDestructiveCheck(t: { kind: DesktopActionKind; action: string; name?: string; hasExpect: boolean; focusedName?: string }, required: boolean): PolicyVerdict {
  if (!required || t.hasExpect) return { ok: true };
  let why: string | undefined;
  const label = (t.name ?? '').replace(/[‘’]/g, "'");
  if (t.kind === 'quit') why = 'quitting an app';
  else if (t.kind === 'key') {
    why = destructiveChord(t.action);
    // Return / Enter / space presses the focused control: if it was focused by name, its label counts
    const fl = (t.focusedName ?? '').replace(/[‘’]/g, "'");
    if (!why && fl && PRESS_KEY.test(t.action.trim()) && DESTRUCTIVE_NAME.test(fl)) why = `pressing ${t.action} on the focused "${t.focusedName}"`;
  }
  else if (t.kind === 'menu' && DESTRUCTIVE_NAME.test((t.action.split('>').pop() ?? '').replace(/[‘’]/g, "'"))) why = `the menu item "${t.action}"`;
  // focus never presses anything (the backend sends a real focus action, never a click); every other action on such a label counts
  else if ((t.kind === 'act' || t.kind === 'point') && t.action !== 'focus' && DESTRUCTIVE_NAME.test(label)) why = `"${t.name}"`;
  if (!why) return { ok: true };
  return { ok: false, code: 'policy_denied', message: `${why} looks destructive: repeat the call with an explicit "expect" describing the intended result (e.g. {"window_present":{"title_regex":"Saved"}} or {"element_absent":{"name":"Draft"}}). The harness verifies it after acting.` };
}

export class DesktopSession {
  readonly cfg: DesktopConfig;
  readonly vault: SecretVault;
  readonly mask: (s: string) => string;
  readonly fence: FenceTracker;
  readonly limiter: ActionLimiter;
  /** Replays have their own, higher per-minute cap (a recording is not a model acting blind). */
  readonly replayLimiter: ActionLimiter;
  private replaySteps = 0;
  /** Label of the control last focused by a `focus` action (until another action moves the focus). */
  private focusedName?: string;
  readonly stopFile: string;
  recorder?: TrajectoryRecorder;
  backend?: DesktopBackend;
  driver?: ScanActVerifyDriver;
  /** Apps the user allowed for the rest of the session (auto mode consent). */
  readonly approvedApps = new Set<string>();
  /** Electron apps relaunched with a debugging port (F5), by window id `cdp:<app>`. */
  readonly electron = new Map<string, ElectronBridge>();
  /** Consent for Electron relaunches, per app. */
  readonly electronConsent = new Map<string, boolean>();
  /** OCR regions of the last screenshot per window (F6). */
  regions?: { windowId?: string; regions: Region[]; scale: number };
  startWarnings: string[] = [];
  private starting?: Promise<ScanActVerifyDriver>;
  private turn: number | string = 0;
  private offKill: () => void;
  private releaseStop: () => void;
  closed = false;

  constructor(readonly env: DesktopEnv) {
    this.cfg = desktopConfig(env.config);
    this.vault = new SecretVault(env.config.homeDir);
    this.mask = makeMasker(() => this.vault.usedValues());
    this.fence = new FenceTracker(this.cfg.maxActionsPerTurn);
    this.limiter = new ActionLimiter(this.cfg.maxActionsPerMinute, this.cfg.maxIdenticalActions);
    this.replayLimiter = new ActionLimiter(Math.max(1000, this.cfg.maxActionsPerMinute), this.cfg.maxIdenticalActions);
    this.stopFile = stopFilePath(env.config.homeDir, this.cfg.stopFile);
    this.releaseStop = watchStopFile(this.stopFile, this.cfg.stopPollMs);
    // The global kill switch (WS5) stops desktop input too: shut the backend down at once.
    this.offKill = onKill(() => void this.shutdownNow());
    if (this.cfg.record) {
      this.recorder = new TrajectoryRecorder(path.join(env.workspace, '.tugline', 'runs', `${env.sessionId.replace(/[^\w.-]/g, '_')}-desktop`), {
        session: env.sessionId,
        surface: 'desktop',
        model: env.model,
        versions: { tugline: '1.0' },
      });
    }
  }

  beginTurn(turn: number | string): void {
    this.turn = turn;
    this.fence.beginTurn(turn);
  }

  /** Start the backend once; health and permissions are checked at start (F1). */
  ensure(): Promise<ScanActVerifyDriver> {
    if (this.driver) return Promise.resolve(this.driver);
    if (this.closed) return Promise.reject(new BackendError('the desktop session was closed (kill switch); /desktop resume to start again', 'killed'));
    if (!this.starting) {
      this.starting = (async () => {
        const backend = backendFactory ? backendFactory(this.cfg, this.env) : createBackend(this.cfg);
        await backend.start();
        const driver = new ScanActVerifyDriver(backend, {
          snapshotTokens: this.cfg.snapshotTokens,
          maxRepeated: this.cfg.maxRepeatedSiblings,
          maxTextChars: this.cfg.maxTextChars,
          settleMs: this.cfg.settleMs,
          activationWaitMs: this.cfg.activationWaitMs,
          electronApps: this.cfg.electronApps,
          mask: this.mask,
          log: (m) => this.env.notice?.(m),
        });
        const h = await driver.health().catch((e) => ({ ok: false, message: (e as Error).message }) as { ok: boolean; message?: string; permissions?: Record<string, boolean> });
        if (!h.ok) this.startWarnings.push(`desktop backend ${backend.name}: ${h.message ?? 'health check failed'}${h.permissions ? ` (permissions: ${Object.entries(h.permissions).map(([k, v]) => `${k}=${v}`).join(', ')})` : ''}`);
        const warn = (backend as CuaDriverBackend).warnings;
        if (Array.isArray(warn)) this.startWarnings.push(...warn);
        if (this.cfg.mirrorDriverRecording && backend.startRecording && this.recorder) await backend.startRecording(path.join(this.recorder.dir, 'driver')).catch(() => false);
        this.backend = backend;
        this.driver = driver;
        return driver;
      })().catch((e) => {
        this.starting = undefined;
        throw e;
      });
    }
    return this.starting;
  }

  /** Kill switch target: release input and stop the backend now (bounded). */
  private async shutdownNow(): Promise<void> {
    this.closed = true;
    const b = this.backend;
    this.backend = undefined;
    this.driver = undefined;
    this.starting = undefined;
    const bridges = [...this.electron.values()];
    this.electron.clear();
    await Promise.all([b?.shutdown(), ...bridges.map((x) => x.close())].map((p) => Promise.resolve(p).catch(() => undefined)));
  }

  async close(): Promise<void> {
    this.releaseStop();
    this.offKill();
    if (this.backend?.stopRecording) await this.backend.stopRecording().catch(() => undefined);
    this.recorder?.flushMeta({ endedAt: new Date().toISOString() });
    await this.shutdownNow();
  }

  /** Kill switch state, including a STOP file nobody has polled yet. */
  killed(): PolicyVerdict {
    const k = assertNotKilled();
    if (!k.ok) return k;
    if (stopFileExists(this.stopFile)) return { ok: false, code: 'killed', message: `the STOP file ${this.stopFile} exists: all automation is stopped until a human removes it (/desktop resume)` };
    return { ok: true };
  }

  /** The window a ref, window id or app name refers to, without any backend call (for approvals). */
  windowFor(a: { ref?: string; window_id?: string; app?: string }): Partial<RawWindow> | undefined {
    const d = this.driver;
    if (a.window_id?.startsWith('cdp:')) return { app: a.window_id.slice(4), windowId: a.window_id };
    if (a.ref && /^f?\d*e\d+$/.test(a.ref)) {
      const b = [...this.electron.values()].find((x) => x.driver.latest?.root && JSON.stringify(x.driver.latest.root).includes(`"ref":"${a.ref}"`));
      return b ? { app: b.app, windowId: b.windowId } : undefined;
    }
    if (!d) return a.app ? { app: a.app } : undefined;
    if (a.ref) return d.windowOfRef(a.ref);
    if (a.window_id) return d.windowById(a.window_id) ?? { app: a.window_id };
    if (a.app) return { app: a.app };
    return d.lastWindow;
  }

  /** The policy guard (runs after resolving the target, before acting). */
  guard: DesktopGuard = async (t, kind, action) => this.check(t, kind, action, true);

  /**
   * Guard for `tug desktop-replay`: every check a live action gets (kill switch and STOP file, self-protection,
   * deny list, the destructive rule, the rate limit) except the fence rule, which exists because a model acts blind
   * between turns and no model is choosing here.
   */
  replayGuard: DesktopGuard = async (t, kind, action) => this.check(t, kind, action, false);

  private check(t: DesktopTarget, kind: DesktopActionKind, action: string, fence: boolean): PolicyVerdict {
    const k = this.killed();
    if (!k.ok) return k;
    const sp = selfProtectCheck(t.window, this.cfg.denyApps);
    if (!sp.ok) return sp;
    const d = desktopDestructiveCheck({ kind, action, name: t.node?.name, hasExpect: !!t.hasExpect, focusedName: this.focusedName }, this.cfg.requireExpectForDestructive);
    if (!d.ok) return d;
    // track what has the keyboard focus (a destructive control focused, then Return/space, is a press)
    if (kind === 'act' && action === 'focus') this.focusedName = t.node?.name;
    else if (kind !== 'key' && kind !== 'scroll') this.focusedName = undefined;
    if (fence) {
      const f = this.fenceCheck(t, kind, action);
      if (!f.ok) return f;
    }
    // typing is not a loop: "7777" is four identical key presses. Only repeated identical clicks/actions on one target are limited.
    const typing = kind === 'type' || kind === 'set_value' || (kind === 'key' && [...action].length === 1);
    // a replay: own (higher) cap, and scrolling carries a step counter so a recording that scrolls repeatedly is not a loop
    const sig = `${kind}:${action}:${t.key ? `${t.key.role}|${t.key.name}|${t.key.nth}` : t.ref ?? t.window.windowId}`;
    const r = fence ? this.limiter.take(sig, { identicalOk: typing }) : this.replayLimiter.take(kind === 'scroll' ? `${sig}:${++this.replaySteps}` : sig, { identicalOk: typing });
    if (!r.ok) return r;
    if (fence) this.fenceRecord(t, kind, action);
    return { ok: true };
  }

  /** Desktop-only fences: menus, app switches and blind pixel clicks change what is on screen. */
  private desktopFence(kind: DesktopActionKind): string | undefined {
    if (kind === 'menu') return 'invokes a menu';
    if (kind === 'launch' || kind === 'activate' || kind === 'quit') return 'switches apps';
    if (kind === 'point') return 'pixel action';
    return undefined;
  }

  /** S9/S10 fence classification for element and key actions (shared with the browser). */
  fenceTarget(t: Pick<DesktopTarget, 'node'>, kind: DesktopActionKind, action: string): FenceTarget {
    if (kind === 'key') return { kind: 'key', action: /^(enter|return)$/i.test(action) ? 'Enter' : action };
    if (kind === 'type' || kind === 'set_value' || kind === 'scroll') return { kind: 'type', action };
    return { kind: 'act', action: action === 'press' ? 'click' : action, role: t.node?.role, name: t.node?.name, states: t.node?.states };
  }

  fenceWhy(t: Pick<DesktopTarget, 'node'>, kind: DesktopActionKind, action: string): string | undefined {
    return this.desktopFence(kind) ?? fenceReason(this.fenceTarget(t, kind, action));
  }

  private fenceCheck(t: Pick<DesktopTarget, 'node'>, kind: DesktopActionKind, action: string): PolicyVerdict {
    const own = this.desktopFence(kind);
    if (own && this.fence.actionsThisTurn > 0) return { ok: false, code: 'policy_denied', message: `fence rule: this action is a fence (${own}) and must be the only action in its turn. Send it alone next turn.` };
    const f = this.fence.check(own ? { kind: 'type' } : this.fenceTarget(t, kind, action));
    if (!f.ok) return { ...f, message: f.message?.replace('browser_snapshot', 'desktop_snapshot').replace('can change the page', 'can change the window') };
    return f;
  }

  private fenceRecord(t: Pick<DesktopTarget, 'node'>, kind: DesktopActionKind, action: string): void {
    // A desktop fence is recorded as a navigation so the tracker blocks the rest of the turn.
    this.fence.record(this.desktopFence(kind) ? { kind: 'navigate' } : this.fenceTarget(t, kind, action));
  }

  record(tool: string, args: Record<string, unknown>, r: Partial<DesktopActResult> & { path?: CascadePath | string }, extra: { expect?: Expect; window?: Partial<RawWindow> } = {}): void {
    const w = extra.window ?? (r.target ? { app: r.target.app, title: r.target.window } : undefined);
    if (this.recorder) {
      const t = r.target;
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(args)) if (v !== undefined) clean[k] = typeof v === 'string' ? this.mask(v) : v;
      this.recorder.write({
        turn: this.turn,
        tool,
        path: r.path,
        args: clean,
        url: w ? `desktop://${encodeURIComponent(w.app ?? '')}/${encodeURIComponent(w.title ?? '')}` : undefined,
        target: t?.role ? { role: t.role, name: t.name, key: t.key } : undefined,
        preHash: r.preHash,
        outcome: r.outcome,
        errorCode: r.errorCode,
        diff: r.diff ? this.mask(r.diff).slice(0, 4000) : undefined,
        expect: extra.expect,
      });
    }
    this.env.emit?.({ type: 'automation', surface: 'desktop', tool, path: r.path, outcome: r.outcome, errorCode: r.errorCode });
  }

  stats(): { stats: Record<string, number>; text: string } {
    const s = pathStats(this.recorder?.steps ?? []);
    return { stats: s, text: formatPathStats(s) };
  }
}

// ------------------------------------------------------------ registry

const sessions = new Map<string, DesktopSession>();
const turns = new Map<string, number | string>();

export function noteDesktopTurn(sessionId: string, turn: number | string): void {
  turns.set(sessionId, turn);
  sessions.get(sessionId)?.beginTurn(turn);
}

export function getDesktopSession(env: DesktopEnv): DesktopSession {
  let s = sessions.get(env.sessionId);
  if (s?.closed && !assertNotKilled().ok) return s;
  if (!s || s.closed) {
    if (s) void s.close();
    s = new DesktopSession(env);
    sessions.set(env.sessionId, s);
    const t = turns.get(env.sessionId);
    if (t !== undefined) s.beginTurn(t);
  }
  return s;
}

export function peekDesktopSession(sessionId: string): DesktopSession | undefined {
  return sessions.get(sessionId);
}

export async function closeDesktopSession(sessionId: string): Promise<void> {
  const s = sessions.get(sessionId);
  sessions.delete(sessionId);
  turns.delete(sessionId);
  await s?.close();
}

export async function closeAllDesktopSessions(): Promise<void> {
  await Promise.all([...sessions.keys()].map(closeDesktopSession));
}
