/**
 * `buildTimeline()`: the data behind `GET /api/timeline`, the branch's
 * commits, the current HEAD's snapshots, the live working tree point and the
 * stale groups of previous HEADs.
 */
import {
  EMPTY_TREE_SHA,
  type SnapshotInfo,
  type TimelineCommitPoint,
  type TimelinePoint,
  type TimelineResponse,
  type TimelineStaleGroup,
} from '../../types/localHistory.js';

import type { SnapshotConfig } from './config.js';
import { runGit, tryRunGit } from './git-exec.js';
import type { LiveTreeState } from './live-tree.js';
import type { RepoContext } from './repo-context.js';
import { listSnapshots } from './snapshot-store.js';

/** Branch commits returned before `omittedCommits` counts the rest. */
export const MAX_BRANCH_COMMITS = 50;
/** Commits shown from the merge-base down (the merge-base itself included). */
const MERGE_BASE_CONTEXT = 3;
/** Commits shown when there is no branch to speak of (on the default branch, no base ref). */
const FALLBACK_COMMITS = 8;
const SHORT_SHA_LENGTH = 7;

const LOG_FORMAT = '%H%x00%T%x00%P%x00%ct%x00%s%x1e';

interface LoggedCommit {
  sha: string;
  treeSha: string;
  parentSha: string | null;
  committedAt: string;
  subject: string;
}

export interface TimelineDeps {
  /** Must be fresh (resolved for this request). */
  ctx: RepoContext;
  /** The existing `GitDiffParser` helpers. */
  parser: {
    getOriginDefaultBranch(): Promise<string | null>;
    getDefaultBranch(): Promise<string | null>;
  };
  liveTree: { get(): Promise<LiveTreeState> };
  config: Pick<SnapshotConfig, 'staleTtlMs'>;
}

/** HEAD sha plus the current group's snapshot shas, oldest first. */
export function timelineFingerprint(headSha: string | null, snapshotShas: string[]): string {
  return [headSha ?? 'unborn', ...snapshotShas].join(':');
}

/** Parses `git log --format=<LOG_FORMAT>` output, newest first. */
export function parseLogRecords(output: string): LoggedCommit[] {
  const commits: LoggedCommit[] = [];
  for (const rawRecord of output.split('\x1e')) {
    const record = rawRecord.replace(/^\n/, '');
    if (record === '') continue;
    const [sha = '', treeSha = '', parents = '', unix = '', ...subject] = record.split('\0');
    if (!sha) continue;
    commits.push({
      sha,
      treeSha,
      parentSha: parents.split(' ')[0] || null,
      committedAt: new Date(Number(unix) * 1000).toISOString(),
      subject: subject.join('\0'),
    });
  }
  return commits;
}

async function logCommits(cwd: string, args: string[]): Promise<LoggedCommit[]> {
  return parseLogRecords(
    await runGit(['log', '--first-parent', `--format=${LOG_FORMAT}`, ...args, '--'], {
      cwd,
      trim: false,
    }),
  );
}

async function resolveBaseRef(parser: TimelineDeps['parser']): Promise<string | null> {
  return (await parser.getOriginDefaultBranch()) ?? (await parser.getDefaultBranch());
}

/** Commits oldest → newest, plus how many older branch commits were left out. */
async function collectCommits(
  ctx: RepoContext,
  baseRef: string | null,
): Promise<{ commits: LoggedCommit[]; mergeBase: string | null; omitted: number }> {
  if (!ctx.headSha) return { commits: [], mergeBase: null, omitted: 0 };
  const cwd = ctx.toplevel;
  const mergeBase = baseRef ? await tryRunGit(['merge-base', ctx.headSha, baseRef], { cwd }) : null;

  if (!mergeBase || mergeBase === ctx.headSha) {
    const commits = await logCommits(cwd, [`--max-count=${FALLBACK_COMMITS}`, ctx.headSha]);
    return { commits: commits.reverse(), mergeBase: null, omitted: 0 };
  }

  const range = `${mergeBase}..${ctx.headSha}`;
  const branch = await logCommits(cwd, [`--max-count=${MAX_BRANCH_COMMITS + 1}`, range]);
  if (branch.length > MAX_BRANCH_COMMITS) {
    const total = Number(
      await runGit(['rev-list', '--first-parent', '--count', range, '--'], { cwd }),
    );
    // The `+N older` marker sits at the bottom, so the merge-base context is dropped:
    // the points stay contiguous.
    return {
      commits: branch.slice(0, MAX_BRANCH_COMMITS).reverse(),
      mergeBase,
      omitted: total - MAX_BRANCH_COMMITS,
    };
  }
  const context = await logCommits(cwd, [`--max-count=${MERGE_BASE_CONTEXT}`, mergeBase]);
  return { commits: [...branch, ...context].reverse(), mergeBase, omitted: 0 };
}

async function buildStaleGroups(
  ctx: RepoContext,
  stale: SnapshotInfo[],
  staleTtlMs: number,
): Promise<TimelineStaleGroup[]> {
  const byHead = new Map<string | null, SnapshotInfo[]>();
  for (const snapshot of stale) {
    byHead.set(snapshot.baseHeadSha, [...(byHead.get(snapshot.baseHeadSha) ?? []), snapshot]);
  }
  const groups = await Promise.all(
    [...byHead].map(async ([headSha, snapshots]): Promise<TimelineStaleGroup> => {
      const newest = Math.max(...snapshots.map((s) => Date.parse(s.createdAt)));
      const headSubject = headSha
        ? await tryRunGit(['log', '-1', '--format=%s', headSha, '--'], { cwd: ctx.toplevel })
        : null;
      return {
        headSha,
        headShortSha: headSha ? headSha.slice(0, SHORT_SHA_LENGTH) : null,
        headSubject,
        snapshots,
        expiresAt: new Date(newest + staleTtlMs).toISOString(),
      };
    }),
  );
  // Newest first.
  return groups.sort((a, b) => Date.parse(b.expiresAt) - Date.parse(a.expiresAt));
}

export async function buildTimeline(deps: TimelineDeps): Promise<TimelineResponse> {
  const { ctx } = deps;
  const baseRef = await resolveBaseRef(deps.parser);
  const [{ commits, mergeBase, omitted }, snapshots, live] = await Promise.all([
    collectCommits(ctx, baseRef),
    listSnapshots(ctx, 'worktree'),
    deps.liveTree.get(),
  ]);

  const current = snapshots.filter((s) => s.baseHeadSha === ctx.headSha);
  const stale = snapshots.filter((s) => s.baseHeadSha !== ctx.headSha);

  const points: TimelinePoint[] = commits.map(
    (commit): TimelineCommitPoint => ({
      kind: 'commit',
      id: commit.sha,
      sha: commit.sha,
      shortSha: commit.sha.slice(0, SHORT_SHA_LENGTH),
      parentSha: commit.parentSha,
      subject: commit.subject,
      committedAt: commit.committedAt,
      isHead: commit.sha === ctx.headSha,
      isMergeBase: commit.sha === mergeBase,
    }),
  );
  for (const snapshot of current) points.push({ kind: 'snapshot', id: snapshot.sha, snapshot });

  const headTree = commits.find((c) => c.sha === ctx.headSha)?.treeSha ?? EMPTY_TREE_SHA;
  const previousTree = current.at(-1)?.treeSha ?? headTree;
  points.push({
    kind: 'live',
    id: 'live',
    sameAsPrevious: live.treeSha !== null && live.treeSha === previousTree,
    untrackedIncluded: live.untrackedIncluded,
    warning: live.warning,
  });

  return {
    version: 1,
    head: {
      sha: ctx.headSha,
      branch: ctx.branch,
      detached: ctx.branch === null,
      unborn: ctx.headSha === null,
    },
    baseRef,
    points,
    omittedCommits: omitted,
    operationInProgress: ctx.operationInProgress,
    staleGroups: await buildStaleGroups(ctx, stale, deps.config.staleTtlMs),
    fingerprint: timelineFingerprint(
      ctx.headSha,
      current.map((s) => s.sha),
    ),
  };
}
