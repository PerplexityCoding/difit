import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import type {
  TimelineCommitPoint,
  TimelineLivePoint,
  TimelinePoint,
  TimelineResponse,
} from '../../types/localHistory.js';
import { GitDiffParser } from '../git-diff.js';

import { DEFAULT_SNAPSHOT_CONFIG } from './config.js';
import { createLiveTreeProvider } from './live-tree.js';
import { resolveRepoContext } from './repo-context.js';
import { createSnapshot } from './snapshot-store.js';
import { createTestRepo, type TestRepo } from './test-repo.js';
import { buildTimeline, MAX_BRANCH_COMMITS, parseLogRecords } from './timeline.js';

const commitPoints = (timeline: TimelineResponse) =>
  timeline.points.filter((p): p is TimelineCommitPoint => p.kind === 'commit');
const livePoint = (timeline: TimelineResponse) => timeline.points.at(-1) as TimelineLivePoint;
const describePoint = (point: TimelinePoint) =>
  point.kind === 'commit'
    ? `${point.subject}${point.isHead ? ' [HEAD]' : ''}${point.isMergeBase ? ' [mb]' : ''}`
    : point.kind === 'snapshot'
      ? `#${point.snapshot.seq}`
      : 'live';

describe('buildTimeline', () => {
  let repo: TestRepo;

  const build = async (dir = repo.dir) => {
    const ctx = await resolveRepoContext(dir);
    if (!ctx) throw new Error('not a repo');
    return buildTimeline({
      ctx,
      parser: new GitDiffParser(dir),
      liveTree: createLiveTreeProvider({ ctx }),
      config: DEFAULT_SNAPSHOT_CONFIG,
    });
  };

  const snapshot = async (label?: string) => {
    const ctx = await resolveRepoContext(repo.dir);
    if (!ctx) throw new Error('not a repo');
    const result = await createSnapshot(ctx, { trigger: 'cli', label });
    if (result.status !== 'created') throw new Error(`snapshot ${result.reason}`);
    return result.snapshot;
  };

  const emptyCommits = async (count: number, prefix: string) => {
    for (let i = 1; i <= count; i++) {
      await repo.git('commit', '-q', '--allow-empty', '--no-verify', '-m', `${prefix} ${i}`);
    }
  };

  afterEach(async () => {
    await repo.cleanup();
  });

  describe('commits', () => {
    beforeEach(async () => {
      repo = await createTestRepo({ commits: 4 });
    });

    it('shows the branch commits above the merge-base and 2 context commits', async () => {
      await repo.git('checkout', '-q', '-b', 'feature');
      await emptyCommits(2, 'feature');
      const timeline = await build();

      expect(timeline.points.map(describePoint)).toEqual([
        'commit 2',
        'commit 3',
        'commit 4 [mb]',
        'feature 1',
        'feature 2 [HEAD]',
        'live',
      ]);
      expect(timeline).toMatchObject({
        version: 1,
        baseRef: 'main',
        omittedCommits: 0,
        operationInProgress: null,
        staleGroups: [],
        head: { branch: 'feature', detached: false, unborn: false },
      });
      const [first] = commitPoints(timeline);
      expect(first?.shortSha).toBe(first?.sha.slice(0, 7));
      expect(first?.parentSha).toMatch(/^[0-9a-f]{40}$/);
    });

    it('shows the last 8 commits on the default branch', async () => {
      await emptyCommits(6, 'more');
      const timeline = await build();
      const commits = commitPoints(timeline);
      expect(commits).toHaveLength(8);
      expect(commits.map((c) => c.subject).at(-1)).toBe('more 6');
      expect(commits.some((c) => c.isMergeBase)).toBe(false);
      expect(commits.at(-1)?.isHead).toBe(true);
    });

    it('falls back to the last commits without a default branch', async () => {
      await repo.git('branch', '-q', '-m', 'trunk');
      const timeline = await build();
      expect(timeline.baseRef).toBeNull();
      expect(commitPoints(timeline).map((c) => c.subject)).toEqual([
        'commit 1',
        'commit 2',
        'commit 3',
        'commit 4',
      ]);
    });

    it(`returns at most ${MAX_BRANCH_COMMITS} branch commits and counts the rest`, async () => {
      await repo.git('checkout', '-q', '-b', 'long');
      await emptyCommits(MAX_BRANCH_COMMITS + 3, 'long');
      const timeline = await build();
      const commits = commitPoints(timeline);
      expect(commits).toHaveLength(MAX_BRANCH_COMMITS);
      expect(commits[0]?.subject).toBe('long 4');
      expect(commits.at(-1)?.subject).toBe(`long ${MAX_BRANCH_COMMITS + 3}`);
      expect(timeline.omittedCommits).toBe(3);
    });

    it('reports a detached HEAD', async () => {
      await repo.git('checkout', '-q', '--detach', 'HEAD~1');
      const timeline = await build();
      expect(timeline.head).toEqual({
        sha: await repo.headSha(),
        branch: null,
        detached: true,
        unborn: false,
      });
      expect(commitPoints(timeline).at(-1)).toMatchObject({ subject: 'commit 3', isHead: true });
    });

    it('reports an in-progress operation', async () => {
      await repo.writeFiles({ '.git/MERGE_HEAD': `${await repo.headSha()}\n` });
      expect((await build()).operationInProgress).toBe('merge');
    });
  });

  it('gives the root commit a null parent', async () => {
    repo = await createTestRepo({ commits: 1 });
    expect(commitPoints(await build())).toEqual([
      expect.objectContaining({ subject: 'commit 1', parentSha: null, isHead: true }),
    ]);
  });

  describe('snapshots and the live point', () => {
    beforeEach(async () => {
      repo = await createTestRepo({ commits: 1 });
    });

    it('puts the current snapshots between HEAD and the live point', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const first = await snapshot('first');
      await repo.writeFiles({ 'a.txt': '2' });
      const second = await snapshot();
      const timeline = await build();

      expect(timeline.points.map(describePoint)).toEqual(['commit 1 [HEAD]', '#1', '#2', 'live']);
      expect(timeline.points[1]).toEqual({ kind: 'snapshot', id: first.sha, snapshot: first });
      expect(timeline.fingerprint).toBe(`${await repo.headSha()}:${first.sha}:${second.sha}`);
    });

    it('marks the live point as the same as the previous point', async () => {
      expect(livePoint(await build())).toEqual({
        kind: 'live',
        id: 'live',
        sameAsPrevious: true,
        untrackedIncluded: true,
        warning: null,
      });

      await repo.writeFiles({ 'new.txt': 'untracked' });
      expect(livePoint(await build()).sameAsPrevious).toBe(false);

      await snapshot();
      expect(livePoint(await build()).sameAsPrevious).toBe(true);
    });

    it('exposes the live tree fallback warning', async () => {
      await repo.git('config', 'difit.snapshot.maxUntrackedFiles', '0');
      await repo.writeFiles({ 'new.txt': 'untracked' });
      expect(livePoint(await build())).toMatchObject({
        sameAsPrevious: false,
        untrackedIncluded: false,
        warning: expect.stringContaining('maxUntrackedFiles') as unknown,
      });
    });

    it('lists the groups of previous HEADs as stale, newest first', async () => {
      // Snapshot dates have second resolution: keep the two groups apart.
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60_000 });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      await repo.writeFiles({ 'a.txt': '1' });
      const old = await snapshot('before commit');
      vi.setSystemTime(Date.now() + 30_000);
      const oldHead = await repo.headSha();
      await repo.commit('commit 2');
      await repo.writeFiles({ 'a.txt': '2' });
      await snapshot();
      const middleHead = await repo.headSha();
      await repo.commit('commit 3');

      const timeline = await build();
      expect(timeline.points.map(describePoint)).toEqual([
        'commit 1',
        'commit 2',
        'commit 3 [HEAD]',
        'live',
      ]);
      expect(timeline.staleGroups.map((g) => g.headSubject)).toEqual(['commit 2', 'commit 1']);
      const oldGroup = timeline.staleGroups[1];
      expect(oldGroup).toEqual({
        headSha: oldHead,
        headShortSha: oldHead.slice(0, 7),
        headSubject: 'commit 1',
        snapshots: [old],
        expiresAt: new Date(
          Date.parse(old.createdAt) + DEFAULT_SNAPSHOT_CONFIG.staleTtlMs,
        ).toISOString(),
      });
      expect(timeline.staleGroups[0]?.headSha).toBe(middleHead);
    });
  });

  it('handles an unborn HEAD: snapshots and live only', async () => {
    repo = await createTestRepo({ unborn: true });
    await repo.writeFiles({ 'a.txt': '1' });
    await snapshot();
    const timeline = await build();
    expect(timeline.head).toEqual({ sha: null, branch: 'main', detached: false, unborn: true });
    expect(timeline.points.map(describePoint)).toEqual(['#1', 'live']);
    expect(livePoint(timeline).sameAsPrevious).toBe(true);
    expect(timeline.fingerprint).toMatch(/^unborn:[0-9a-f]{40}$/);
  });
});

describe('parseLogRecords', () => {
  it('parses subjects with separators and root commits', () => {
    const output = 'a'.repeat(40) + '\0' + 't'.repeat(40) + '\0\0' + '1700000000\0fix: a: b\x1e\n';
    expect(parseLogRecords(output)).toEqual([
      {
        sha: 'a'.repeat(40),
        treeSha: 't'.repeat(40),
        parentSha: null,
        committedAt: '2023-11-14T22:13:20.000Z',
        subject: 'fix: a: b',
      },
    ]);
  });
});
