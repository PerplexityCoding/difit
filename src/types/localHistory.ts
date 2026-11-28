// Local history (snapshots) types shared by the server, the CLI and the client.

export type SnapshotTrigger = 'stop' | 'prompt' | 'cli' | 'ui';

export type OperationInProgress = 'rebase' | 'merge' | 'cherry-pick' | 'revert';

export interface SnapshotInfo {
  /** refs/difit/wip/<worktree-id>/<head-sha|unborn>/<seq> */
  ref: string;
  /** Full commit sha. */
  sha: string;
  /** 7 characters, the same length the diff pipeline returns. */
  shortSha: string;
  treeSha: string;
  /** Parent commit; null when created on an unborn HEAD. */
  baseHeadSha: string | null;
  worktreeId: string;
  seq: number;
  label: string | null;
  trigger: SnapshotTrigger;
  sessionId: string | null;
  /** ISO 8601, from the committer date (second resolution). */
  createdAt: string;
  /** Untracked files left out because of the size limit. */
  skippedFiles: number;
}

export type SnapshotSkipReason =
  /** Same tree as the latest snapshot in the group. */
  | 'unchanged'
  /** Group is empty and the tree equals HEAD^{tree}. */
  | 'clean'
  /** A rebase, merge, cherry-pick or revert is in progress. */
  | 'operation-in-progress'
  | 'too-many-untracked'
  /** Hook mode only: difit.snapshot.enabled is not true. */
  | 'disabled'
  /** Hook mode only. */
  | 'not-a-repo'
  /** The ref race was lost 5 times in a row. */
  | 'conflict';

export type SnapshotResult =
  | {
      status: 'created';
      snapshot: SnapshotInfo;
      pruned: number;
      /** Untracked files left out because of the size limit (repo-relative). */
      skippedPaths: string[];
    }
  | { status: 'skipped'; reason: SnapshotSkipReason; detail?: string };
