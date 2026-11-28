/**
 * Live tree provider: the tree of the whole working tree (untracked files
 * included) that the `.` target is diffed against, memoised briefly so that
 * one page load (diff + timeline) builds it once.
 */
import { readSnapshotConfig, type SnapshotConfig } from './config.js';
import type { RepoContext } from './repo-context.js';
import { buildWorkingTree, TooManyUntrackedError } from './working-tree.js';

export interface LiveTreeState {
  /** `null` when the build fell back (see `warning`). */
  treeSha: string | null;
  /** False when the fallback (`git diff <base>`, no untracked files) applies. */
  untrackedIncluded: boolean;
  /** Why the fallback applies; `null` otherwise. */
  warning: string | null;
  /** Untracked files left out because of `maxFileSize`. */
  skippedFiles: number;
}

export interface LiveTreeProvider {
  get(): Promise<LiveTreeState>;
  /** For `GitDiffParser.setLiveTreeResolver()`. Never throws. */
  resolveTree(): Promise<string | null>;
  /** Drops the memoised tree (file-watch events). */
  invalidate(): void;
}

const DEFAULT_TTL_MS = 1000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createLiveTreeProvider(options: {
  ctx: Pick<RepoContext, 'toplevel'>;
  readConfig?: () => Promise<SnapshotConfig>;
  ttlMs?: number;
  now?: () => number;
  onWarning?: (message: string) => void;
}): LiveTreeProvider {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const onWarning = options.onWarning ?? ((message: string) => console.warn(message));
  const readConfig = options.readConfig ?? (() => readSnapshotConfig(options.ctx, { onWarning }));

  let cached: { state: LiveTreeState; at: number } | null = null;
  let inFlight: Promise<LiveTreeState> | null = null;
  // Bumped by invalidate() so a build that started earlier isn't cached or reused.
  let generation = 0;
  // Logged once per failure streak: git's messages carry temp paths that differ every time.
  let failing = false;

  const build = async (): Promise<LiveTreeState> => {
    try {
      const { treeSha, skippedFiles } = await buildWorkingTree(options.ctx, await readConfig());
      failing = false;
      return { treeSha, untrackedIncluded: true, warning: null, skippedFiles: skippedFiles.length };
    } catch (error) {
      const warning = `untracked files are not shown: ${errorMessage(error)}`;
      if (!(error instanceof TooManyUntrackedError) && !failing) {
        onWarning(
          `difit: live tree unavailable, falling back to git diff (${errorMessage(error)})`,
        );
        failing = true;
      }
      return { treeSha: null, untrackedIncluded: false, warning, skippedFiles: 0 };
    }
  };

  const get = (): Promise<LiveTreeState> => {
    if (cached && now() - cached.at < ttlMs) return Promise.resolve(cached.state);
    if (inFlight) return inFlight;
    const started = generation;
    const promise = build().then((state) => {
      if (started === generation) {
        cached = { state, at: now() };
        inFlight = null;
      }
      return state;
    });
    inFlight = promise;
    return promise;
  };

  return {
    get,
    resolveTree: async () => (await get()).treeSha,
    invalidate: () => {
      generation++;
      cached = null;
      inFlight = null;
    },
  };
}
