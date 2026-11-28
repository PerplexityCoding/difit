// Test-only builders for timeline data.
import type {
  SnapshotInfo,
  SnapshotTrigger,
  TimelineCommitPoint,
  TimelineLivePoint,
  TimelinePoint,
  TimelineResponse,
  TimelineSnapshotPoint,
  TimelineStaleGroup,
} from '../../../types/localHistory.js';

export const sha = (seed: string): string => seed.repeat(40).slice(0, 40);

export function commitPoint(
  id: string,
  parentSha: string | null,
  overrides: Partial<TimelineCommitPoint> = {},
): TimelineCommitPoint {
  return {
    kind: 'commit',
    id,
    sha: id,
    shortSha: id.slice(0, 7),
    parentSha,
    subject: `commit ${id.slice(0, 7)}`,
    committedAt: '2026-11-28T10:00:00.000Z',
    isHead: false,
    isMergeBase: false,
    ...overrides,
  };
}

export function snapshotInfo(
  id: string,
  seq: number,
  baseHeadSha: string | null,
  overrides: Partial<SnapshotInfo> = {},
): SnapshotInfo {
  return {
    ref: `refs/difit/wip/main/${baseHeadSha ?? 'unborn'}/${String(seq).padStart(4, '0')}`,
    sha: id,
    shortSha: id.slice(0, 7),
    treeSha: sha('e'),
    baseHeadSha,
    worktreeId: 'main',
    seq,
    label: `turn ${seq}`,
    trigger: 'stop' satisfies SnapshotTrigger,
    sessionId: null,
    createdAt: '2026-11-28T11:00:00.000Z',
    skippedFiles: 0,
    ...overrides,
  };
}

export function snapshotPoint(
  id: string,
  seq: number,
  baseHeadSha: string | null,
  overrides: Partial<SnapshotInfo> = {},
): TimelineSnapshotPoint {
  return { kind: 'snapshot', id, snapshot: snapshotInfo(id, seq, baseHeadSha, overrides) };
}

export function livePoint(overrides: Partial<TimelineLivePoint> = {}): TimelineLivePoint {
  return {
    kind: 'live',
    id: 'live',
    sameAsPrevious: false,
    untrackedIncluded: true,
    warning: null,
    ...overrides,
  };
}

export function timelineResponse(
  points: TimelinePoint[],
  overrides: Partial<TimelineResponse> = {},
): TimelineResponse {
  const head = points.find((point) => point.kind === 'commit' && point.isHead);
  return {
    version: 1,
    head: { sha: head?.id ?? null, branch: 'feature', detached: false, unborn: !head },
    baseRef: 'origin/main',
    points,
    omittedCommits: 0,
    operationInProgress: null,
    staleGroups: [],
    fingerprint: points.map((point) => point.id).join(':'),
    ...overrides,
  };
}

export function staleGroup(
  headSha: string | null,
  snapshots: SnapshotInfo[],
  overrides: Partial<TimelineStaleGroup> = {},
): TimelineStaleGroup {
  return {
    headSha,
    headShortSha: headSha?.slice(0, 7) ?? null,
    headSubject: 'wip: login',
    snapshots,
    expiresAt: '2026-12-04T11:00:00.000Z',
    ...overrides,
  };
}
