import { promises as fs } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';

import type { OperationInProgress, SnapshotInfo } from '../../types/localHistory.js';

import type { SnapshotConfig } from './config.js';
import { GitError, runGit } from './git-exec.js';
import { linkedWorktreeId, MAIN_WORKTREE_ID, type RepoContext } from './repo-context.js';

type PruneReason = 'orphan-worktree' | 'max-per-head' | 'stale-ttl' | 'max-stale-groups';

export interface PrunePlan {
  deleteRefs: Array<{ ref: string; sha: string; reason: PruneReason }>;
}

export interface PlanPruneInput {
  /** All groups of all worktrees. */
  snapshots: SnapshotInfo[];
  currentWorktreeId: string;
  /** `null` when HEAD is unborn. */
  currentHead: string | null;
  liveWorktreeIds: ReadonlySet<string>;
  operationInProgress: OperationInProgress | null;
  now: number;
  config: Pick<SnapshotConfig, 'maxPerHead' | 'maxStaleGroups' | 'staleTtlMs'>;
}

function newestCreatedAt(group: SnapshotInfo[]): number {
  return Math.max(...group.map((s) => Date.parse(s.createdAt)));
}

/**
 * Decides which snapshot refs to delete. Pure: no git access.
 *
 * 1. orphan worktrees (id not live)                 → delete all
 * 2. current group                                  → keep the newest `maxPerHead`
 * 3. stale groups of the current worktree           → delete when the newest is older than
 *                                                     `staleTtl`, then keep the newest
 *                                                     `maxStaleGroups` groups
 * 4. other live worktrees                           → untouched (each prunes itself)
 *
 * Nothing is pruned while a rebase/merge/cherry-pick/revert is in progress,
 * because HEAD flaps during those.
 */
export function planPrune(input: PlanPruneInput): PrunePlan {
  const deleteRefs: PrunePlan['deleteRefs'] = [];
  if (input.operationInProgress) return { deleteRefs };

  const { config, currentWorktreeId, currentHead, now } = input;
  const remove = (snapshots: SnapshotInfo[], reason: PruneReason) => {
    for (const s of snapshots) deleteRefs.push({ ref: s.ref, sha: s.sha, reason });
  };

  const staleGroups = new Map<string, SnapshotInfo[]>();
  const currentGroup: SnapshotInfo[] = [];

  for (const snapshot of input.snapshots) {
    if (snapshot.worktreeId !== currentWorktreeId) {
      if (!input.liveWorktreeIds.has(snapshot.worktreeId)) remove([snapshot], 'orphan-worktree');
      continue;
    }
    if (snapshot.baseHeadSha === currentHead) {
      currentGroup.push(snapshot);
      continue;
    }
    const key = snapshot.baseHeadSha ?? '';
    const group = staleGroups.get(key) ?? [];
    group.push(snapshot);
    staleGroups.set(key, group);
  }

  currentGroup.sort((a, b) => a.seq - b.seq);
  const excess = currentGroup.length - Math.max(1, config.maxPerHead);
  if (excess > 0) remove(currentGroup.slice(0, excess), 'max-per-head');

  const cutoff = now - config.staleTtlMs;
  const survivors: SnapshotInfo[][] = [];
  for (const group of staleGroups.values()) {
    if (newestCreatedAt(group) < cutoff || config.staleTtlMs === 0) {
      remove(group, 'stale-ttl');
    } else {
      survivors.push(group);
    }
  }
  survivors.sort((a, b) => newestCreatedAt(b) - newestCreatedAt(a));
  for (const group of survivors.slice(Math.max(0, config.maxStaleGroups))) {
    remove(group, 'max-stale-groups');
  }

  return { deleteRefs };
}

async function readFileOrNull(path: string): Promise<string | null> {
  try {
    return await fs.readFile(path, 'utf8');
  } catch {
    return null;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Worktree ids that still exist: `main` plus `wt-<name>` for every
 * `<commonDir>/worktrees/<name>` whose work tree is still on disk. A locked worktree (e.g. on an unmounted
 * drive) counts as live, and so does one whose admin files can't be read.
 */
export async function listLiveWorktreeIds(
  ctx: Pick<RepoContext, 'commonDir' | 'worktreeId'>,
): Promise<Set<string>> {
  const live = new Set<string>([MAIN_WORKTREE_ID, ctx.worktreeId]);
  const adminRoot = join(ctx.commonDir, 'worktrees');
  let entries: string[];
  try {
    entries = await fs.readdir(adminRoot);
  } catch {
    return live;
  }
  await Promise.all(
    entries.map(async (name) => {
      const adminDir = join(adminRoot, name);
      const id = linkedWorktreeId(name);
      if (await pathExists(join(adminDir, 'locked'))) {
        live.add(id);
        return;
      }
      const gitdir = (await readFileOrNull(join(adminDir, 'gitdir')))?.trim();
      if (!gitdir) {
        // Not a readable worktree admin dir: be conservative.
        if (await pathExists(adminDir)) live.add(id);
        return;
      }
      const dotGit = isAbsolute(gitdir) ? gitdir : resolve(adminDir, gitdir);
      if (await pathExists(dotGit)) live.add(id);
    }),
  );
  return live;
}

/**
 * Deletes refs in one `update-ref --stdin` transaction with verified old
 * values: either every ref is deleted or none is. Throws on failure.
 */
export async function deleteSnapshotRefs(
  ctx: Pick<RepoContext, 'toplevel'>,
  refs: ReadonlyArray<{ ref: string; sha: string }>,
): Promise<number> {
  if (refs.length === 0) return 0;
  const input = refs.map(({ ref, sha }) => `delete ${ref} ${sha}\n`).join('');
  await runGit(['update-ref', '--stdin'], { cwd: ctx.toplevel, input });
  return refs.length;
}

/**
 * Applies a prune plan atomically. When a ref changed concurrently the whole
 * transaction is skipped (and logged); the next prune redoes it.
 */
export async function applyPrune(
  ctx: Pick<RepoContext, 'toplevel'>,
  plan: PrunePlan,
  options: { onWarning?: (message: string) => void } = {},
): Promise<number> {
  try {
    return await deleteSnapshotRefs(ctx, plan.deleteRefs);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    (options.onWarning ?? ((m) => console.warn(m)))(
      `difit: snapshot prune skipped (${error.message})`,
    );
    return 0;
  }
}
