/**
 * v1.8 ask-once helpers for the floor tests: the auto-mode decision for a command (policy, then the auto-mode pipeline
 * with an always-ALLOW classifier), and the human's "Always allow".
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PermissionPolicy, type CheckInput } from '../src/core/permissions/policy.js';
import { evaluateAutoMode, DEFAULT_AUTO_MODE, type AutoDecision } from '../src/core/approver/automode.js';
import { rememberApproval } from '../src/core/approver/autoApprovals.js';
import { createDenialState } from '../src/core/approver/denial.js';
import { trackTmp } from './helpers.js';

export type AutoCall = string | { command: string; cwd?: string };

export async function autoDecision(ws: string, c: AutoCall, home?: string): Promise<AutoDecision> {
  const call = typeof c === 'string' ? { command: c } : c;
  const input: CheckInput = { tool: 'bash', kind: 'execute', command: call.command, ...(call.cwd ? { cwd: path.resolve(ws, call.cwd) } : {}) };
  const d = new PermissionPolicy({ workspace: ws, mode: 'auto', allow: [], deny: [], protectedPaths: ['.git/**'], additionalDirectories: [] }).check(input);
  if (d.decision !== 'ask') return { decision: d.decision, step: 'policy', reason: d.reason };
  let st = createDenialState();
  return evaluateAutoMode({ tool: 'bash', input, args: { command: call.command }, reason: d.reason }, { workspace: ws, session: `askonce-${Math.random()}`, state: st, setState: (x) => (st = x), config: { ...DEFAULT_AUTO_MODE }, classify: async () => 'ALLOW', messages: [{ role: 'user', content: 'do the task' }], projectCode: home ? { homeDir: home } : {} });
}

/** The calls that do NOT ask the human the first time in auto mode (expected: none). */
export async function notAskedFirstTime(ws: string, calls: AutoCall[]): Promise<string[]> {
  const bad: string[] = [];
  for (const c of calls) {
    const d = await autoDecision(ws, c);
    if (d.decision !== 'ask') bad.push(`${JSON.stringify(c)} → ${d.decision} by ${d.step}`);
  }
  return bad;
}

/** Routine project-code calls: each asks once (step project-code, "Always allow" offered), then runs without asking. */
export async function notRememberedAfterAlways(ws: string, calls: AutoCall[]): Promise<string[]> {
  const home = trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), 'oh-askonce-')));
  const bad: string[] = [];
  for (const c of calls) {
    const first = await autoDecision(ws, c, home);
    const r = first.projectCode?.remember;
    if (first.step !== 'project-code' || !r) {
      bad.push(`${JSON.stringify(c)}: first ${first.decision} by ${first.step}${first.projectCode?.notRemembered ? ` (${first.projectCode.notRemembered})` : ''}`);
      continue;
    }
    rememberApproval(home, r.key, r.fingerprint, r.files);
    const again = await autoDecision(ws, c, home);
    if (again.decision !== 'allow') bad.push(`${JSON.stringify(c)}: after "Always allow" ${again.decision} by ${again.step}: ${again.reason}`);
  }
  return bad;
}
