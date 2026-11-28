/**
 * Local history HTTP API, registered by `server.ts`:
 *
 * - `GET /api/timeline` → `TimelineResponse`
 * - `POST /api/snapshots` `{ label? }` → `SnapshotResult` (201 created, 200 skipped)
 * - `DELETE /api/snapshots/groups/:head` (`:head` = old HEAD sha or `unborn`) → `{ deleted }`,
 *   409 for the current group
 *
 * All three answer 400 when disabled (stdin / `--pr` mode).
 */
import type { Express, Response } from 'express';

import type { DiffSelection } from '../../types/diff.js';
import type {
  SnapshotInfo,
  SnapshotResult,
  SnapshotTrigger,
  TimelineResponse,
} from '../../types/localHistory.js';
import type { WatchEvent } from '../../types/watch.js';
import type { CommentPromptDiffContext } from '../../utils/commentFormatting.js';
import { formatSnapshotPromptNote } from '../../utils/snapshotPromptNote.js';

import { readSnapshotConfig } from './config.js';
import { createLiveTreeProvider, type LiveTreeProvider } from './live-tree.js';
import { resolveRepoContext, type RepoContext } from './repo-context.js';
import { clearSnapshots, createSnapshot, listSnapshots, pruneSnapshots } from './snapshot-store.js';
import { startSnapshotWatcher, type SnapshotWatcher } from './snapshot-watcher.js';
import { buildTimeline } from './timeline.js';

export interface LocalHistoryDeps {
  app: Express;
  parser: {
    setLiveTreeResolver(resolver: (() => Promise<string | null>) | null): void;
    getOriginDefaultBranch(): Promise<string | null>;
    getDefaultBranch(): Promise<string | null>;
  };
  repositoryPath: string;
  /** `FileWatcherService.broadcast`, for `timelineChanged`. */
  broadcast?: (event: WatchEvent) => void;
  /** Called when the snapshot watcher sees HEAD move. */
  invalidateDiffCache?: () => void;
  /** False in stdin / `--pr` mode. */
  enabled: boolean;
  onWarning?: (message: string) => void;
}

export interface LocalHistory {
  /** Runs one prune and starts the snapshot watcher. Call after the server listens. */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Drops the memoised live tree (file-watch events). */
  invalidateLiveTree(): void;
  /** Prompt context naming the snapshot target of `selection`; undefined otherwise. */
  promptContext(selection: DiffSelection): CommentPromptDiffContext | undefined;
  /**
   * difit fork (claude replies): takes a snapshot of the current worktree and
   * HEAD. Ignores `difit.snapshot.enabled` unless `onlyIfEnabled` is set. Null
   * when local history is disabled (stdin / `--pr`) or outside a repository.
   */
  takeSnapshot(options: TakeSnapshotOptions): Promise<TakeSnapshotOutcome | null>;
}

interface TakeSnapshotOptions {
  trigger: SnapshotTrigger;
  label: string | null;
  /** Skip with `disabled` unless difit.snapshot.enabled is true (like the hooks). */
  onlyIfEnabled?: boolean;
}

export interface TakeSnapshotOutcome {
  result: SnapshotResult;
  /** Newest snapshot of the current group after the call. */
  latest: SnapshotInfo | null;
  /** For a created snapshot: the one before it in the group (null: the base is HEAD). */
  previous: SnapshotInfo | null;
  /** The group's HEAD commit; null when unborn. */
  headSha: string | null;
}

const MAX_LABEL_INPUT = 1000;
const GROUP_HEAD_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64}|unborn)$/;

const UNAVAILABLE_LIVE_TREE = {
  get: () =>
    Promise.resolve({
      treeSha: null,
      untrackedIncluded: false,
      warning: 'untracked files are not shown: the live tree is unavailable',
      skippedFiles: 0,
    }),
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function registerLocalHistory(deps: LocalHistoryDeps): LocalHistory {
  const { app, parser, repositoryPath, enabled } = deps;
  const onWarning = deps.onWarning ?? ((message: string) => console.warn(message));

  // Snapshots of this worktree, by sha, for prompt notes (refreshed on each API call).
  let knownSnapshots: SnapshotInfo[] = [];
  let watcher: SnapshotWatcher | null = null;

  let liveTree: Promise<LiveTreeProvider | null> | null = null;
  const getLiveTree = () =>
    (liveTree ??= resolveRepoContext(repositoryPath).then(
      (ctx) => (ctx ? createLiveTreeProvider({ ctx, onWarning }) : null),
      (error: unknown) => {
        onWarning(`difit: live tree disabled (${errorMessage(error)})`);
        return null;
      },
    ));

  if (enabled) {
    // Installed now, not in start(): the initial `difit .` diff is computed before listen().
    parser.setLiveTreeResolver(async () => (await getLiveTree())?.resolveTree() ?? null);
  }

  const refreshKnownSnapshots = async (ctx: RepoContext) => {
    knownSnapshots = await listSnapshots(ctx, 'worktree');
  };

  /** Fresh repo context, or a 400 answer when disabled or outside a repository. */
  const contextOr400 = async (res: Response): Promise<RepoContext | null> => {
    if (!enabled) {
      res.status(400).json({ error: 'Local history is not available for stdin diffs' });
      return null;
    }
    const ctx = await resolveRepoContext(repositoryPath);
    if (!ctx) res.status(400).json({ error: 'Not inside a git work tree' });
    return ctx;
  };

  app.get('/api/timeline', async (_req, res) => {
    try {
      const ctx = await contextOr400(res);
      if (!ctx) return;
      const tree = await getLiveTree();
      const config = await readSnapshotConfig(ctx, { onWarning });
      const timeline: TimelineResponse = await buildTimeline({
        ctx,
        parser,
        config,
        liveTree: tree ?? UNAVAILABLE_LIVE_TREE,
      });
      knownSnapshots = [
        ...timeline.points.flatMap((p) => (p.kind === 'snapshot' ? [p.snapshot] : [])),
        ...timeline.staleGroups.flatMap((g) => g.snapshots),
      ];
      res.json(timeline);
    } catch (error) {
      console.error('Error building the timeline:', error);
      res.status(500).json({ error: `Failed to build the timeline: ${errorMessage(error)}` });
    }
  });

  app.post('/api/snapshots', async (req, res) => {
    try {
      const ctx = await contextOr400(res);
      if (!ctx) return;
      const body: unknown = req.body;
      const rawLabel =
        typeof body === 'object' && body !== null ? (body as { label?: unknown }).label : undefined;
      if (rawLabel !== undefined && rawLabel !== null && typeof rawLabel !== 'string') {
        res.status(400).json({ error: 'label must be a string' });
        return;
      }
      const result: SnapshotResult = await createSnapshot(ctx, {
        label: rawLabel?.slice(0, MAX_LABEL_INPUT) ?? null,
        trigger: 'ui',
        onWarning,
      });
      if (result.status === 'created') knownSnapshots.push(result.snapshot);
      res.status(result.status === 'created' ? 201 : 200).json(result);
    } catch (error) {
      console.error('Error creating a snapshot:', error);
      res.status(500).json({ error: `Failed to create the snapshot: ${errorMessage(error)}` });
    }
  });

  app.delete('/api/snapshots/groups/:head', async (req, res) => {
    try {
      const ctx = await contextOr400(res);
      if (!ctx) return;
      const head = req.params.head;
      if (!GROUP_HEAD_PATTERN.test(head)) {
        res.status(400).json({ error: 'head must be a full commit sha or "unborn"' });
        return;
      }
      const headSha = head === 'unborn' ? null : head;
      if (headSha === ctx.headSha) {
        res.status(409).json({ error: 'The current HEAD group cannot be deleted' });
        return;
      }
      const deleted = await clearSnapshots(ctx, { headSha });
      await refreshKnownSnapshots(ctx);
      res.json({ deleted });
    } catch (error) {
      console.error('Error deleting a snapshot group:', error);
      res.status(500).json({ error: `Failed to delete the group: ${errorMessage(error)}` });
    }
  });

  const findSnapshot = (shortSha: string) =>
    shortSha.length >= 7 && /^[0-9a-f]+$/.test(shortSha)
      ? knownSnapshots.find((s) => s.sha.startsWith(shortSha))
      : undefined;

  return {
    async start() {
      if (!enabled) return;
      try {
        const ctx = await resolveRepoContext(repositoryPath);
        if (!ctx) return;
        try {
          await pruneSnapshots(ctx, await readSnapshotConfig(ctx, { onWarning }), { onWarning });
          await refreshKnownSnapshots(ctx);
        } catch (error) {
          onWarning(`difit: snapshot prune at startup failed (${errorMessage(error)})`);
        }
        const { broadcast } = deps;
        if (broadcast) {
          watcher = await startSnapshotWatcher({
            ctx,
            broadcast,
            onHeadChange: deps.invalidateDiffCache,
            onChange: () => {
              void resolveRepoContext(repositoryPath)
                .then((fresh) => (fresh ? refreshKnownSnapshots(fresh) : undefined))
                .catch(() => {});
            },
            onWarning,
          });
        }
      } catch (error) {
        onWarning(`difit: local history unavailable (${errorMessage(error)})`);
      }
    },
    async stop() {
      await watcher?.stop();
      watcher = null;
    },
    invalidateLiveTree() {
      void liveTree?.then((tree) => tree?.invalidate());
    },
    promptContext(selection) {
      const target = findSnapshot(selection.targetCommitish);
      if (!target) return undefined;
      return {
        requestedBaseCommitish: selection.baseCommitish,
        requestedTargetCommitish: selection.targetCommitish,
        baseMode: selection.baseMode,
        note: formatSnapshotPromptNote(findSnapshot(selection.baseCommitish), target),
      };
    },
    async takeSnapshot({ trigger, label, onlyIfEnabled }) {
      if (!enabled) return null;
      const ctx = await resolveRepoContext(repositoryPath);
      if (!ctx) return null;
      const result = await createSnapshot(ctx, {
        label: label?.slice(0, MAX_LABEL_INPUT) ?? null,
        trigger,
        hookMode: onlyIfEnabled === true,
        onWarning,
      });
      const group = await listSnapshots(ctx, 'current');
      await refreshKnownSnapshots(ctx);
      const latest = group.at(-1) ?? null;
      const previous =
        result.status === 'created'
          ? (group.filter((s) => s.seq < result.snapshot.seq).at(-1) ?? null)
          : null;
      return { result, latest, previous, headSha: ctx.headSha };
    },
  };
}
