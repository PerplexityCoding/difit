// Local history (snapshots) types shared by the server, the CLI and the client.

/** Git's empty tree: the base for the first point when there is no parent commit. */
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// 'reply': difit fork (claude replies), taken when Claude replies with snapshot: true.
export type SnapshotTrigger = 'stop' | 'prompt' | 'cli' | 'ui' | 'reply';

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

// ---------------------------------------------------------------------------
// Timeline (GET /api/timeline)

export interface TimelineCommitPoint {
  kind: 'commit';
  /** Full sha. */
  id: string;
  sha: string;
  shortSha: string;
  /** First parent; null for a root commit. */
  parentSha: string | null;
  subject: string;
  /** ISO 8601, from the committer date. */
  committedAt: string;
  isHead: boolean;
  isMergeBase: boolean;
}

export interface TimelineSnapshotPoint {
  kind: 'snapshot';
  /** Full sha of the snapshot commit. */
  id: string;
  snapshot: SnapshotInfo;
}

export interface TimelineLivePoint {
  kind: 'live';
  id: 'live';
  /** The live tree equals the previous point's tree. */
  sameAsPrevious: boolean;
  /** False when the untracked-file limit (or an error) forced the `git diff <base>` fallback. */
  untrackedIncluded: boolean;
  warning: string | null;
}

export type TimelinePoint = TimelineCommitPoint | TimelineSnapshotPoint | TimelineLivePoint;

export interface TimelineStaleGroup {
  /** Null for the `unborn` group. */
  headSha: string | null;
  headShortSha: string | null;
  /** Null when the old HEAD commit is no longer reachable. */
  headSubject: string | null;
  /** Oldest → newest. */
  snapshots: SnapshotInfo[];
  /** Newest snapshot's createdAt + staleTtl (ISO 8601). */
  expiresAt: string;
}

export interface TimelineResponse {
  version: 1;
  head: {
    /** Null when unborn. */
    sha: string | null;
    /** Null when detached. */
    branch: string | null;
    detached: boolean;
    unborn: boolean;
  };
  /** The ref the merge-base is computed against, e.g. `origin/main`. */
  baseRef: string | null;
  /** Oldest → newest; the last point is always the live point (the rail renders newest on top). */
  points: TimelinePoint[];
  /** Older branch commits not returned. */
  omittedCommits: number;
  operationInProgress: OperationInProgress | null;
  /** Newest first; shown collapsed below the history. */
  staleGroups: TimelineStaleGroup[];
  /** HEAD sha + current group snapshot shas, as broadcast in `timelineChanged`. */
  fingerprint: string;
}
