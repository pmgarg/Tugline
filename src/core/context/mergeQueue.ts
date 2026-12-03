/**
 * v1.8 F023/F024 (N48): the serialised merge queue.
 *
 * Every piece of work an isolated agent did in its own worktree (a `task` subagent or workflow item with isolation
 * "worktree", a teammate, a nested subagent) is committed on its branch by the harness when it is collected, and
 * SUBMITTED here: the queue pins the commit the branch pointed to at that moment, so nothing done to the branch
 * afterwards changes what lands. Items keep the order they were submitted in (a sequence number the harness assigns).
 *
 * Landing (`land`) is serialised: one item at a time per repository, in this process (the queue's own pump, which
 * takes waiting items in submission order, never in request order) and across processes (a lock file under the
 * harness home, shared with the task board's merge). For each item, in order:
 *   1. nothing to land (already in HEAD) → `nothing`;
 *   2. content conflicts with HEAD (`git merge-tree --write-tree`, no tree touched) → `conflict`: the item and its
 *      branch are KEPT for resolution, nothing is half-merged;
 *   3. it would overwrite the user's uncommitted changes → `dirty-overlap` (kept; the dirty work is never touched);
 *   4. verifyBeforeMerge (default on; a project cannot turn it off): the would-be merge commit is checked out in a
 *      scratch worktree and the harness runs the project check there. A failure that is not pre-existing on HEAD, or
 *      an item that changed the check's own inputs, → `verify-failed`: only that item is blocked, the next lands;
 *   5. land: a two-tree `read-tree -m -u` carries the user's staged and unstaged changes forward, and HEAD moves with
 *      a compare-and-swap `update-ref` (another writer in between → rolled back, nothing lost); the branch is deleted.
 *
 * Members cannot skip or reorder it: they have no merge tool (worktree_merge is the main agent's), the queue has no
 * API to move an item, their sandbox mounts the main checkout and its git directory read-only, and the commit that
 * lands is the one pinned at submission. Every decision is reported to `onRecord` (the lead's hash-chained journal).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { HarnessConfig } from '../config.js';
import type { CommandWrap } from '../tools/shell.js';
import { runTreeCheck, type TreeCheckResult } from './worktreeCheck.js';
import { assertContained, containedPath, dirtyFiles, GitError, gitFor, IDENT, NO_EXEC_DIFF, repoKey, worktreesRoot, worktreeSettings } from './worktreeGit.js';

export type QueueItemState = 'queued' | 'merging' | 'merged' | 'conflict' | 'dirty-overlap' | 'verify-failed' | 'nothing' | 'error' | 'dropped';

/** States that hold an item for resolution: it stays in the queue, its branch is kept, later items are not blocked. */
export const BLOCKED_STATES: readonly QueueItemState[] = ['conflict', 'dirty-overlap', 'verify-failed', 'error'];

export interface QueueItem {
  /** submission order (assigned by the harness) */
  seq: number;
  branch: string;
  /** the commit pinned at submission: what lands */
  commit: string;
  /** the commit the work started from */
  base?: string;
  label: string;
  /** who submitted it (session id) */
  owner: string;
  submittedAt: string;
  state: QueueItemState;
  message?: string;
  conflicts?: string[];
  check?: TreeCheckResult;
  /** the merge commit that landed */
  landed?: string;
}

export interface LandOptions {
  cfg: HarnessConfig;
  /** command wrapper (OS sandbox) for the git calls that change the user's tree */
  wrap?: CommandWrap;
  /** asked when the policy says the verification command needs approval; absent = it does not run (unverified) */
  askCheck?: (command: string, reason: string) => Promise<boolean>;
  signal?: AbortSignal;
  /** S8: every decision, for the journal */
  onRecord?: (rec: Record<string, unknown>) => void;
  /** keep the branch after it landed */
  keepBranch?: boolean;
}

const queues = new Map<string, MergeQueue>();

/** The queue of the repository whose top level is `repoRoot` (one per repository in this process). */
export function mergeQueueFor(repoRoot: string): MergeQueue {
  const real = fs.realpathSync(repoRoot);
  let q = queues.get(real);
  if (!q) queues.set(real, (q = new MergeQueue(real)));
  return q;
}

// ------------------------------------------------------------ cross-process lock

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Hold the repository's merge lock while `fn` runs (the queue and the task board's merge share it). A lock left by a
 * process that is gone is taken over; otherwise this waits (bounded) and then fails without landing anything.
 */
export async function withMergeLock<T>(cfg: Pick<HarnessConfig, 'homeDir'>, repo: string, fn: () => Promise<T>, o: { timeoutMs?: number } = {}): Promise<T> {
  const dir = path.join(cfg.homeDir, 'merge-queue');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${repoKey(repo)}.lock`);
  const deadline = Date.now() + (o.timeoutMs ?? 20 * 60_000);
  const token = `${process.pid} ${Date.now()} ${Math.random().toString(36).slice(2)}`;
  for (;;) {
    try {
      fs.writeFileSync(file, token, { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      let holder = '';
      try {
        holder = fs.readFileSync(file, 'utf8');
      } catch {
        continue; // released meanwhile
      }
      const pid = Number(holder.split(' ')[0]);
      if (!Number.isInteger(pid) || pid <= 0 || (pid !== process.pid && !alive(pid))) {
        try {
          if (fs.readFileSync(file, 'utf8') === holder) fs.rmSync(file, { force: true });
        } catch {
          /* raced */
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error(`another merge into ${repo} is still running (lock ${file}, held by pid ${pid}); try again when it has finished`);
      await sleep(100);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (fs.readFileSync(file, 'utf8') === token) fs.rmSync(file, { force: true });
    } catch {
      /* gone */
    }
  }
}

// ------------------------------------------------------------ the queue

interface Waiter {
  it: QueueItem;
  o: LandOptions;
  resolve: (it: QueueItem) => void;
  reject: (e: unknown) => void;
}

export class MergeQueue {
  private items: QueueItem[] = [];
  private seq = 0;
  private waiting: Waiter[] = [];
  private busy = false;

  constructor(readonly repo: string) {}

  /** Every item, in submission order (a copy: callers cannot reorder the queue). */
  list(): QueueItem[] {
    return this.items.map((i) => ({ ...i }));
  }

  /** The latest item for a branch (dropped ones excluded). */
  find(branch: string): QueueItem | undefined {
    return [...this.items].reverse().find((i) => i.branch === branch && i.state !== 'dropped');
  }

  /** Items submitted before `branch`'s that have not landed or been dropped (shown, never skipped silently). */
  ahead(branch: string): QueueItem[] {
    const it = this.find(branch);
    return it ? this.items.filter((i) => i.seq < it.seq && (i.state === 'queued' || i.state === 'merging')) : [];
  }

  /**
   * Submit a branch: its current commit is pinned. A branch already queued (not landed) keeps its place; a branch
   * whose earlier item was blocked is submitted again at the end (with what the branch holds now: its resolution).
   */
  async submit(o: { branch: string; base?: string; label: string; owner: string; cfg: HarnessConfig; commit?: string }): Promise<QueueItem> {
    const prev = this.find(o.branch);
    if (prev && (prev.state === 'queued' || prev.state === 'merging')) return prev;
    const git = gitFor(o.cfg);
    let commit = o.commit;
    try {
      commit ??= (await git(this.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${o.branch}^{commit}`])).trim();
    } catch {
      throw new Error(`no branch ${o.branch} in ${this.repo}`);
    }
    if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new Error(`no branch ${o.branch} in ${this.repo}`);
    const it: QueueItem = { seq: ++this.seq, branch: o.branch, commit, base: o.base, label: o.label, owner: o.owner, submittedAt: new Date().toISOString(), state: 'queued' };
    this.items.push(it);
    return it;
  }

  /** Take an item out of the queue (the main agent or the human decides; its branch is kept). */
  drop(branch: string): QueueItem | undefined {
    const it = this.find(branch);
    if (!it || it.state === 'merging' || it.state === 'merged') return undefined;
    it.state = 'dropped';
    it.message = `${it.branch} was taken out of the merge queue (the branch is kept)`;
    return { ...it };
  }

  /**
   * Land one item (serialised). Items requested at the same time land in submission order. A blocked item can be
   * landed again (after its branch was fixed): it is submitted again with what its branch holds now.
   */
  async land(branch: string, o: LandOptions): Promise<QueueItem> {
    let it = this.find(branch);
    if (!it) throw new Error(`${branch} is not in the merge queue`);
    if (it.state === 'merged' || it.state === 'nothing') return { ...it };
    if (BLOCKED_STATES.includes(it.state)) it = await this.submit({ branch, base: it.base, label: it.label, owner: it.owner, cfg: o.cfg });
    const item = it;
    return new Promise<QueueItem>((resolve, reject) => {
      this.waiting.push({ it: item, o, resolve, reject });
      // requests made together (several worktree_merge calls in one reply) are collected first, then land in submission order
      setImmediate(() => void this.pump());
    });
  }

  /** Land every queued item, in submission order (each verified on its own; a blocked one does not stop the rest). */
  async landAll(o: LandOptions): Promise<QueueItem[]> {
    const todo = this.items.filter((i) => i.state === 'queued');
    return Promise.all(todo.map((i) => this.land(i.branch, o)));
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.waiting.length) {
        this.waiting.sort((a, b) => a.it.seq - b.it.seq);
        const w = this.waiting.shift()!;
        try {
          if (w.it.state === 'dropped' || w.it.state === 'merged') w.resolve({ ...w.it });
          else w.resolve(await withMergeLock(w.o.cfg, this.repo, () => this.landOne(w.it, w.o)));
        } catch (e) {
          w.it.state = 'error';
          w.it.message = (e as Error).message;
          w.reject(e);
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async landOne(it: QueueItem, o: LandOptions): Promise<QueueItem> {
    const git = gitFor(o.cfg);
    const repo = this.repo;
    const done = (state: QueueItemState, message: string, extra: Partial<QueueItem> = {}): QueueItem => {
      Object.assign(it, { state, message, ...extra });
      o.onRecord?.({ type: 'merge_queue', seq: it.seq, branch: it.branch, commit: it.commit, state, message, ...(extra.conflicts ? { conflicts: extra.conflicts } : {}), ...(extra.check ? { check: { state: extra.check.state, command: extra.check.command, exitCode: extra.check.exitCode } } : {}), ...(extra.landed ? { landed: extra.landed } : {}) });
      return { ...it };
    };
    it.state = 'merging';
    try {
      const oldHead = (await git(repo, ['rev-parse', 'HEAD'])).trim();
      const ahead = Number((await git(repo, ['rev-list', '--count', `${oldHead}..${it.commit}`])).trim());
      if (!ahead) {
        await this.deleteBranch(it, o);
        return done('nothing', `${it.branch} has nothing that is not already in the current branch`);
      }
      // 2. content conflicts, without touching any tree
      let conflicts: string[] = [];
      try {
        await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', oldHead, it.commit]);
      } catch (e) {
        if (e instanceof GitError && e.code === 1) conflicts = e.stdout.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
        else throw e;
      }
      if (conflicts.length) return done('conflict', `${it.branch} conflicts with the current branch in ${conflicts.join(', ')}; nothing was merged and the branch is kept for resolution (fix it on the branch, then run worktree_merge for it again)`, { conflicts });
      // 3. the user's uncommitted work is never overwritten
      const mergeBase = (await git(repo, ['merge-base', oldHead, it.commit])).trim();
      const incoming = (await git(repo, ['diff', ...NO_EXEC_DIFF, '--name-only', '-z', '--no-renames', mergeBase, it.commit])).split('\0').filter(Boolean);
      const touched = new Set(incoming);
      const dirty = (await dirtyFiles(repo, (cwd, args) => git(cwd, args))).filter((f) => touched.has(f));
      if (dirty.length) return done('dirty-overlap', `landing ${it.branch} would overwrite your uncommitted changes in ${dirty.join(', ')}; commit or stash them, then run worktree_merge for it again. Nothing was merged.`, { conflicts: dirty });
      // the merge commit, built without touching any tree (merge-tree → commit-tree: no hooks can run)
      const tree = (await git(repo, ['merge-tree', '--write-tree', '--no-messages', oldHead, it.commit])).split('\n')[0]!.trim();
      const landed = (await git(repo, [...IDENT, 'commit-tree', tree, '-p', oldHead, '-p', it.commit, '-m', `Merge ${it.branch} (${it.label})`.slice(0, 200)])).trim();
      // 4. verify exactly that result before it lands
      let check: TreeCheckResult | undefined;
      if (worktreeSettings(o.cfg).verifyBeforeMerge) {
        check = await this.verify(landed, it, o, incoming);
        if (check.state === 'altered') return done('verify-failed', `${it.branch} changed the project check's own inputs (${(check.altered ?? []).join(', ')}), so the merged result cannot be verified by it; nothing landed and the branch is kept. Review those changes and merge them yourself if they are intended.`, { check });
        if (check.state === 'failed') {
          const atHead = await this.verify(oldHead, it, o);
          if (atHead.state === 'failed') check = { ...check, preexisting: true, reason: `the check also fails on the current branch without ${it.branch} (exit ${atHead.exitCode})` };
          else return done('verify-failed', `${it.branch} merges cleanly, but the merged result fails the project check (\`${check.command}\`, exit ${check.exitCode}); nothing landed and the branch is kept. Fix it on the branch, then run worktree_merge for it again.`, { check });
        }
      }
      if (o.signal?.aborted) return done('queued', 'cancelled before landing; still queued');
      // 5. land: carry the user's staged and unstaged changes forward (checked not to overlap), move HEAD only if nobody moved it
      await git(repo, ['read-tree', '-m', '-u', oldHead, landed], { wrap: o.wrap });
      try {
        await git(repo, ['update-ref', '-m', `merge ${it.branch} (merge queue #${it.seq})`, 'HEAD', landed, oldHead], { wrap: o.wrap });
      } catch (e) {
        await git(repo, ['read-tree', '-m', '-u', landed, oldHead], { wrap: o.wrap }).catch(() => undefined);
        throw e;
      }
      await git(repo, ['update-ref', 'ORIG_HEAD', oldHead]).catch(() => undefined);
      await this.deleteBranch(it, o);
      return done('merged', `merged ${it.branch} (${landed.slice(0, 10)})${check ? `; project check: ${check.state}${check.command ? ` (\`${check.command}\`)` : ''}${check.preexisting ? ` — ${check.reason}` : ''}${check.state === 'unverified' && check.reason ? ` — ${check.reason}` : ''}` : ''}`, { landed, check, conflicts: undefined });
    } catch (e) {
      return done('error', `merging ${it.branch} failed; your working tree is unchanged and the branch is kept: ${(e as Error).message}`);
    }
  }

  /** The branch goes once its pinned commit is in; a branch that moved since submission is kept. */
  private async deleteBranch(it: QueueItem, o: LandOptions): Promise<void> {
    if (o.keepBranch) return;
    const git = gitFor(o.cfg);
    const now = await git(this.repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${it.branch}^{commit}`]).then((x) => x.trim(), () => '');
    if (now && now === it.commit) await git(this.repo, ['update-ref', '-d', `refs/heads/${it.branch}`, it.commit]).catch(() => undefined);
  }

  /** Check out `commit` in a scratch worktree (under the worktrees root) and run the harness check there. */
  private async verify(commit: string, it: QueueItem, o: LandOptions, changed?: string[]): Promise<TreeCheckResult> {
    const git = gitFor(o.cfg);
    const root = worktreesRoot(o.cfg);
    const dir = containedPath(root, repoKey(this.repo), `queue-verify-${it.seq}-${changed ? 'merge' : 'head'}`);
    fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
    if (fs.existsSync(dir)) {
      fs.rmSync(assertContained(root, dir), { recursive: true, force: true });
      await git(this.repo, ['worktree', 'prune']).catch(() => undefined);
    }
    await git(this.repo, ['worktree', 'add', '--quiet', '--detach', dir, commit]);
    try {
      return await runTreeCheck(dir, o.cfg, { ask: o.askCheck, signal: o.signal, ...(changed ? { baseDir: this.repo, changed } : {}) });
    } finally {
      await git(this.repo, ['worktree', 'remove', '--force', dir]).catch(() => undefined);
      if (fs.existsSync(dir)) fs.rmSync(assertContained(root, dir), { recursive: true, force: true });
      await git(this.repo, ['worktree', 'prune']).catch(() => undefined);
    }
  }
}

/** One line per item, for tool results and /status. */
export function describeQueue(items: QueueItem[]): string {
  const live = items.filter((i) => i.state !== 'dropped' && i.state !== 'merged' && i.state !== 'nothing');
  if (!live.length) return 'The merge queue is empty.';
  return `Merge queue (submission order):\n${live.map((i) => `  #${i.seq} ${i.branch} [${i.state}] ${i.label}${i.conflicts?.length ? ` (${i.conflicts.join(', ')})` : ''}`).join('\n')}`;
}
