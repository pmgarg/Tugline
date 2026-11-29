/**
 * v1.1 bridges between the extension and the core that need no `vscode` import (unit-tested in
 * test/vscode-units.test.ts):
 *   - R4: model calls the extension makes itself (pasted-image description, inline edit) go
 *     through the core's admission point, like every agent call;
 *   - R8: the saved / skipped / failed report of flushForShell and saveDocuments;
 *   - R2: the completion badge for run_end;
 *   - v1.8 F011: the chat line for the independent reviewer's events;
 *   - R14: the durable session state carried across agent re-creation in a live chat.
 */
import type { Agent } from '../../src/core/agent/agent.js';
import type { HarnessConfig } from '../../src/core/config.js';
import type { CompletionRequest, CompletionResult, LLMClient } from '../../src/core/llm/client.js';
import type { FlushReport } from '../../src/core/host/workspace.js';
import type { ChatMessage, CompletionStatus, GoalEvent, ReviewEvent, ReviewIssue } from '../../src/core/types.js';
import type { SessionState } from '../../src/core/context/sessionState.js';

// ------------------------------------------------------------ R4

/**
 * One model call made by the extension, admitted against the limits before anything is sent:
 * inside the chat agent's scope (its session, run budget and stats) when there is one, else in a
 * scope of its own for the governed config. A refusal rejects with LLMError kind 'budget'.
 */
export function admittedComplete(client: LLMClient, req: CompletionRequest, o: { agent?: Agent; config: HarnessConfig; kind: string; role: string }): Promise<CompletionResult> {
  if (o.agent) return o.agent.completeWith(client, req, o.role);
  // through the client's own admission module (one instance in the bundle; in tests the extension may load a second copy)
  return client.completeIn({ config: o.config, sessionId: `vscode-${o.kind}`, depth: 0, kind: o.kind, role: o.role }, req);
}

// ------------------------------------------------------------ R8

/** What the host needs to know about an open document. */
export interface DocLike {
  /** uri string (the key the host tracks touched documents by) */
  key: string;
  fsPath: string;
  isDirty: boolean;
  isClosed: boolean;
  save(): Thenable<boolean> | Promise<boolean>;
}

/**
 * flushForShell (R8): save documents the agent edited that the user had not modified; report the
 * ones it must not save silently (the user had unsaved changes: agent-touched documents that were
 * dirty before the agent's edit, and any other dirty document in the workspace) as skipped, and
 * saves that failed.
 */
export async function flushDocuments(docs: DocLike[], touched: Map<string, boolean>, inWorkspace: (fsPath: string) => boolean): Promise<FlushReport> {
  const r: FlushReport = { saved: [], skipped: [], failed: [] };
  for (const d of docs) {
    if (d.isClosed || !d.isDirty) continue;
    const t = touched.get(d.key);
    if (t === false) {
      try {
        if (await d.save()) r.saved.push(d.fsPath);
        else r.failed.push({ path: d.fsPath, error: 'the editor did not save it' });
      } catch (e) {
        r.failed.push({ path: d.fsPath, error: (e as Error).message });
      }
    } else if (t === true || inWorkspace(d.fsPath)) r.skipped.push(d.fsPath);
  }
  return r;
}

/** saveDocuments (R8): save exactly these documents (the user chose "save"). */
export async function saveDocumentsReport(paths: string[], find: (fsPath: string) => DocLike | undefined): Promise<FlushReport> {
  const r: FlushReport = { saved: [], skipped: [], failed: [] };
  for (const p of paths) {
    const d = find(p);
    if (!d || d.isClosed || !d.isDirty) continue; // nothing unsaved any more: the disk is the editor version
    try {
      if (await d.save()) r.saved.push(p);
      else r.failed.push({ path: p, error: 'the editor did not save it' });
    } catch (e) {
      r.failed.push({ path: p, error: (e as Error).message });
    }
  }
  return r;
}

// ------------------------------------------------------------ R2

export interface CompletionBadge {
  state: CompletionStatus['state'];
  /** css modifier */
  cls: 'ok' | 'fail' | 'warn';
  label: string;
  title: string;
  /** one plain sentence for the line under the answer (title keeps the full summary) */
  why: string;
}

/** The chat badge for a run's completion status (none for not_applicable: nothing was changed). */
export function completionBadge(c: CompletionStatus | undefined): CompletionBadge | undefined {
  if (!c || c.state === 'not_applicable') return undefined;
  const label = c.state === 'verified' ? 'Verified' : c.state === 'failed' ? 'Check failed' : 'Not verified';
  // UI tour: the line under an answer quoted config keys; it says what happened in plain words now (details in the tooltip)
  const cmd = c.check?.command ? `\`${c.check.command.length > 60 ? `${c.check.command.slice(0, 57)}…` : c.check.command}\`` : 'the project check';
  const why =
    c.state === 'verified'
      ? `${cmd} passed after the last edit.`
      : c.state === 'failed'
        ? `${cmd} failed after the last edit.`
        : c.declaredUnverifiable
          ? 'The agent said it could not check this.'
          : /harnessCheck: "off"/.test(c.summary)
            ? 'Automatic checks are off for this workspace; the agent\'s own test runs are not counted.'
            : 'No check ran after the last edit.';
  return { state: c.state, cls: c.state === 'verified' ? 'ok' : c.state === 'failed' ? 'fail' : 'warn', label, title: c.summary, why };
}

// ------------------------------------------------------------ v1.8 F011: the independent reviewer

export interface ReviewLine {
  /** css modifier */
  cls: 'ok' | 'warn' | 'fail' | 'info';
  /** codicon name */
  icon: string;
  /** "Reviewed: passed" | "Reviewer found N issues" | … */
  label: string;
  /** one plain line next to the label (round, why it did not run) */
  detail?: string;
  /** the issues, shown expandable (strings are rendered as text, never as HTML) */
  issues?: { where?: string; problem: string; fix?: string }[];
}

/**
 * The chat line for a review event (one place for the wording; the webview renders it with textContent-safe escaping and
 * a native <details> for the issues, so no handler is needed under the strict CSP). Undefined: nothing to show.
 */
export function reviewLine(e: ReviewEvent): ReviewLine | undefined {
  const round = `round ${e.round} of ${e.maxRounds}`;
  const issues = (list: ReviewIssue[]) => list.map((i) => ({ ...(i.file ? { where: `${i.file}${i.line ? `:${i.line}` : ''}` } : {}), problem: i.problem, ...(i.fix ? { fix: i.fix } : {}) }));
  const n = (k: number) => `${k} issue${k === 1 ? '' : 's'}`;
  if (e.phase === 'start') return { cls: 'info', icon: 'eye', label: 'Reviewing the changes', detail: `independent reviewer, ${round}` };
  if (e.phase === 'verdict') {
    if (e.verdict === 'pass') return { cls: 'ok', icon: 'pass-filled', label: 'Reviewed: passed', detail: `independent reviewer, ${round}` };
    return { cls: 'warn', icon: 'warning', label: `Reviewer found ${n(e.issues.length)}`, detail: e.note ? `${round}; ${e.note}` : round, issues: issues(e.issues) };
  }
  const o = e.outcome;
  if (o.status === 'passed' || o.status === 'aborted') return undefined;
  if (o.status === 'issues_open') return { cls: 'fail', icon: 'error', label: `${n(o.issues.length)} left open after review`, detail: o.reason, issues: issues(o.issues) };
  return { cls: 'warn', icon: 'circle-slash', label: 'Not reviewed', detail: o.reason };
}

// ------------------------------------------------------------ v1.8 F029: /goal and its independent verifier

/**
 * The chat line for a goal event (rendered like a review line: escaped text, a native <details> for the citations).
 * A goal the verifier decided reads "judged met" and says no harness check decided it; "met" is only a passing check.
 */
export function goalLine(e: GoalEvent): ReviewLine | undefined {
  const it = e.iteration ? `iteration ${e.iteration}` : '';
  const items = [...(e.citations ?? []).map((c) => ({ where: 'validated', problem: c })), ...(e.dropped ?? []).map((d) => ({ where: 'dropped', problem: `${d.citation}: ${d.why}` }))];
  const dropped = e.dropped?.length ? `; ${e.dropped.length} citation${e.dropped.length === 1 ? '' : 's'} dropped` : '';
  if (e.phase === 'start') return { cls: 'info', icon: 'target', label: 'Working toward the goal', detail: e.condition.length > 160 ? `${e.condition.slice(0, 159)}…` : e.condition };
  if (e.phase === 'iteration') return undefined;
  if (e.phase === 'verdict') {
    if (e.status === 'judged_met') return { cls: 'ok', icon: 'pass', label: 'Judged met by the independent verifier', detail: `${it}; ${e.claims ?? 0} claim${e.claims === 1 ? '' : 's'}, citations validated${dropped}`, issues: items };
    return { cls: 'warn', icon: 'warning', label: 'Verifier: not met yet', detail: `${it}${dropped}`, issues: [...(e.reasons ?? []).map((r) => ({ problem: r })), ...items.filter((x) => x.where === 'dropped')] };
  }
  if (e.status === 'met') return { cls: 'ok', icon: 'pass-filled', label: 'Goal met', detail: e.label && e.label !== 'met' ? `${e.label}: the check passed and the verifier judged it met` : 'the check passed (run by the harness)' };
  if (e.status === 'judged_met') return { cls: 'ok', icon: 'pass', label: 'Goal judged met', detail: 'independent verifier, citations validated; no harness check decided it' };
  return { cls: e.status === 'impossible' ? 'warn' : 'fail', icon: e.status === 'paused' ? 'debug-pause' : 'error', label: `Goal ${e.status === 'impossible' ? 'impossible' : 'not met'}`, detail: e.status ? `${String(e.status).replace(/_/g, ' ')}${e.label && e.label !== 'not met' ? `; ${e.label}` : ''}` : undefined, ...(e.reasons?.length ? { issues: e.reasons.map((r) => ({ problem: r })) } : {}) };
}

// ------------------------------------------------------------ R14

/** The history to hand a re-created agent, carrying the old agent's durable session state with it. */
export function historyWithState(old: Pick<Agent, 'messages' | 'sessionState'>): ChatMessage[] {
  const msgs = old.messages.filter((m) => m.role !== 'system');
  const state: SessionState = old.sessionState();
  Object.defineProperty(msgs, 'sessionState', { value: state, enumerable: false });
  return msgs;
}
