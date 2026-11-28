/**
 * Watches the git common dir (where refs live, for every worktree) and
 * broadcasts `timelineChanged` when HEAD or this worktree's current snapshot
 * group changed. Snapshots are often created by another process (the Claude
 * Code hooks), so this is how a running server notices them.
 */
import { join, relative, sep } from 'node:path';

import type { WatchEvent } from '../../types/watch.js';

import { tryRunGit } from './git-exec.js';
import type { RepoContext } from './repo-context.js';
import { listSnapshots } from './snapshot-store.js';
import { timelineFingerprint } from './timeline.js';

export interface SnapshotWatcher {
  stop(): Promise<void>;
}

export interface SnapshotWatcherOptions {
  ctx: Pick<RepoContext, 'toplevel' | 'gitDir' | 'commonDir' | 'worktreeId' | 'headSha'>;
  broadcast: (event: WatchEvent) => void;
  /** HEAD moved (commit, checkout, reset…): the diff cache is stale. */
  onHeadChange?: () => void;
  /** After every broadcast. */
  onChange?: () => void;
  debounceMs?: number;
  onWarning?: (message: string) => void;
}

const DEFAULT_DEBOUNCE_MS = 250;
const IGNORED = ['objects/**', 'logs/**', 'lfs/**', 'hooks/**'];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

/**
 * `refs/difit`, `refs/difit/wip`, `refs/difit/wip/<wt>`: git creates them in one go
 * with the first snapshot (or after `pack-refs` removed them), and the inotify
 * backend only watches the top one of a directory chain created at once.
 */
function isSnapshotRefAncestor(relativePath: string, worktreeId: string): boolean {
  const path = toPosix(relativePath);
  return path !== 'refs' && `refs/difit/wip/${worktreeId}/`.startsWith(`${path}/`);
}

/** Paths (relative to the common dir) that can change HEAD or the snapshot refs. */
export function isRelevantGitPath(
  relativePath: string,
  options: { worktreeId: string; headPath: string },
): boolean {
  const path = toPosix(relativePath);
  return (
    path === options.headPath ||
    path.startsWith(`refs/difit/wip/${options.worktreeId}/`) ||
    isSnapshotRefAncestor(path, options.worktreeId) ||
    path.startsWith('refs/heads/') ||
    path.startsWith('packed-refs') ||
    path.startsWith('reftable/')
  );
}

async function readFingerprint(
  ctx: SnapshotWatcherOptions['ctx'],
): Promise<{ headSha: string | null; fingerprint: string }> {
  const headSha = await tryRunGit(['rev-parse', '-q', '--verify', 'HEAD'], { cwd: ctx.toplevel });
  const snapshots = await listSnapshots({ ...ctx, headSha }, 'current');
  return {
    headSha,
    fingerprint: timelineFingerprint(
      headSha,
      snapshots.map((s) => s.sha),
    ),
  };
}

export async function startSnapshotWatcher(
  options: SnapshotWatcherOptions,
): Promise<SnapshotWatcher> {
  const { ctx } = options;
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const onWarning = options.onWarning ?? ((message: string) => console.warn(message));
  const relevance = {
    worktreeId: ctx.worktreeId,
    headPath: toPosix(relative(ctx.commonDir, join(ctx.gitDir, 'HEAD'))),
  };

  let last = await readFingerprint(ctx);
  let timer: NodeJS.Timeout | null = null;
  let checking: Promise<void> | null = null;
  let pending = false;
  let stopped = false;

  const check = async () => {
    const next = await readFingerprint(ctx);
    if (stopped || next.fingerprint === last.fingerprint) return;
    const headChanged = next.headSha !== last.headSha;
    last = next;
    if (headChanged) options.onHeadChange?.();
    options.broadcast({
      type: 'timelineChanged',
      fingerprint: next.fingerprint,
      timestamp: new Date().toISOString(),
    });
    options.onChange?.();
  };

  // One check at a time; events during a check schedule one more.
  const runCheck = () => {
    if (checking) {
      pending = true;
      return;
    }
    checking = check()
      .catch((error: unknown) => {
        onWarning(`difit: snapshot watcher check failed (${errorMessage(error)})`);
      })
      .finally(() => {
        checking = null;
        if (pending && !stopped) {
          pending = false;
          runCheck();
        }
      });
  };

  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      runCheck();
    }, debounceMs);
  };

  let subscription: Promise<{ unsubscribe(): Promise<void> } | null> = Promise.resolve(null);

  const subscribeOnce = async (): Promise<{ unsubscribe(): Promise<void> } | null> => {
    // Loaded lazily, like FileWatcherService: no native binding → no live updates.
    const { subscribe } = await import('@parcel/watcher');
    return subscribe(
      ctx.commonDir,
      (error, events) => {
        if (error) {
          onWarning(`difit: snapshot watcher error (${error.message})`);
          return;
        }
        const changes = events.map((e) => ({
          type: e.type,
          path: relative(ctx.commonDir, e.path),
        }));
        if (
          changes.some(
            (c) => c.type === 'create' && isSnapshotRefAncestor(c.path, relevance.worktreeId),
          )
        ) {
          resubscribe();
        }
        if (changes.some((c) => isRelevantGitPath(c.path, relevance))) schedule();
      },
      { ignore: IGNORED },
    );
  };

  // Rescans the tree so the directories created together with an ancestor are watched.
  const resubscribe = () => {
    const previous = subscription;
    subscription = previous
      .then((old) => old?.unsubscribe())
      .then(() => (stopped ? null : subscribeOnce()))
      .then(
        (fresh) => {
          schedule(); // refs written while resubscribing
          return fresh;
        },
        (error: unknown) => {
          onWarning(`difit: snapshot watcher stopped (${errorMessage(error)})`);
          return null;
        },
      );
  };

  try {
    const first = await subscribeOnce();
    subscription = Promise.resolve(first);
  } catch (error) {
    onWarning(
      `difit: snapshot watcher unavailable, the timeline updates on reload only (${errorMessage(error)})`,
    );
  }

  return {
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await (await subscription)?.unsubscribe();
      await checking;
    },
  };
}
