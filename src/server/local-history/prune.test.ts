import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SnapshotInfo } from '../../types/localHistory.js';

import { DEFAULT_SNAPSHOT_CONFIG, type SnapshotConfig } from './config.js';
import { applyPrune, listLiveWorktreeIds, planPrune, type PlanPruneInput } from './prune.js';
import { resolveRepoContext, type RepoContext } from './repo-context.js';
import {
  clearSnapshots,
  createSnapshot,
  listSnapshots,
  pruneSnapshots,
  snapshotRef,
} from './snapshot-store.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-11-28T12:00:00Z');
const H1 = '1'.repeat(40);
const H2 = '2'.repeat(40);
const H3 = '3'.repeat(40);
const H4 = '4'.repeat(40);

function snap(worktreeId: string, head: string | null, seq: number, ageMs = 0): SnapshotInfo {
  const sha = `${worktreeId}-${head ?? 'unborn'}-${seq}`;
  return {
    ref: snapshotRef(worktreeId, head, seq),
    sha,
    shortSha: sha.slice(0, 7),
    treeSha: `tree-${sha}`,
    baseHeadSha: head,
    worktreeId,
    seq,
    label: null,
    trigger: 'stop',
    sessionId: null,
    createdAt: new Date(NOW - ageMs).toISOString(),
    skippedFiles: 0,
  };
}

function plan(overrides: Partial<PlanPruneInput> & { snapshots: SnapshotInfo[] }) {
  const deleted = planPrune({
    currentWorktreeId: 'main',
    currentHead: H1,
    liveWorktreeIds: new Set(['main']),
    operationInProgress: null,
    now: NOW,
    config: DEFAULT_SNAPSHOT_CONFIG,
    ...overrides,
  }).deleteRefs;
  return deleted.map((d) => `${d.ref.replace('refs/difit/wip/', '')} ${d.reason}`).sort();
}

describe('planPrune', () => {
  it.each<{
    name: string;
    snapshots: SnapshotInfo[];
    input?: Partial<PlanPruneInput>;
    config?: Partial<SnapshotConfig>;
    expected: string[];
  }>([
    {
      name: 'keeps everything within the limits',
      snapshots: [snap('main', H1, 1), snap('main', H1, 2), snap('main', H2, 1, DAY)],
      expected: [],
    },
    {
      name: 'caps the current group at maxPerHead, deleting the oldest seqs',
      snapshots: [
        snap('main', H1, 3),
        snap('main', H1, 1),
        snap('main', H1, 2),
        snap('main', H1, 4),
      ],
      config: { maxPerHead: 2 },
      expected: [`main/${H1}/0001 max-per-head`, `main/${H1}/0002 max-per-head`],
    },
    {
      name: 'deletes stale groups whose newest snapshot is older than staleTtl',
      snapshots: [
        snap('main', H2, 1, 8 * DAY),
        snap('main', H2, 2, 8 * DAY),
        snap('main', H3, 1, 8 * DAY),
        snap('main', H3, 2, 6 * DAY),
      ],
      expected: [`main/${H2}/0001 stale-ttl`, `main/${H2}/0002 stale-ttl`],
    },
    {
      name: 'keeps only the newest maxStaleGroups stale groups',
      snapshots: [
        snap('main', H2, 1, 3 * DAY),
        snap('main', H3, 1, 1 * DAY),
        snap('main', H4, 1, 2 * DAY),
      ],
      expected: [`main/${H2}/0001 max-stale-groups`],
    },
    {
      name: 'deletes every stale group with maxStaleGroups=0, keeping the current one',
      snapshots: [snap('main', H1, 1), snap('main', H2, 1), snap('main', null, 1)],
      config: { maxStaleGroups: 0 },
      expected: [`main/${H2}/0001 max-stale-groups`, 'main/unborn/0001 max-stale-groups'],
    },
    {
      name: 'deletes stale groups at once with staleTtl=0',
      snapshots: [snap('main', H2, 1)],
      config: { staleTtlMs: 0 },
      expected: [`main/${H2}/0001 stale-ttl`],
    },
    {
      name: 'treats the unborn group as current while HEAD is unborn',
      snapshots: [snap('main', null, 1), snap('main', null, 2)],
      input: { currentHead: null },
      config: { maxPerHead: 1 },
      expected: ['main/unborn/0001 max-per-head'],
    },
    {
      name: 'deletes every snapshot of an orphan worktree',
      snapshots: [snap('gone', H1, 1), snap('gone', H2, 1)],
      expected: [`gone/${H1}/0001 orphan-worktree`, `gone/${H2}/0001 orphan-worktree`],
    },
    {
      name: 'never touches another live worktree, even over its limits',
      snapshots: [
        snap('wt', H1, 1),
        snap('wt', H1, 2),
        snap('wt', H2, 1, 30 * DAY),
        snap('wt', H3, 1),
        snap('wt', H4, 1),
      ],
      input: { liveWorktreeIds: new Set(['main', 'wt']) },
      config: { maxPerHead: 1, maxStaleGroups: 0 },
      expected: [],
    },
    {
      name: 'prunes from a linked worktree: its own groups and orphans, not main',
      snapshots: [snap('wt', H1, 1), snap('wt', H2, 1), snap('main', H2, 1), snap('old', H1, 1)],
      input: { currentWorktreeId: 'wt', liveWorktreeIds: new Set(['main', 'wt']) },
      config: { maxStaleGroups: 0 },
      expected: [`old/${H1}/0001 orphan-worktree`, `wt/${H2}/0001 max-stale-groups`],
    },
    {
      name: 'applies the TTL before the group cap',
      snapshots: [
        snap('main', H2, 1, 10 * DAY),
        snap('main', H3, 1, 2 * DAY),
        snap('main', H4, 1, 1 * DAY),
      ],
      config: { maxStaleGroups: 2 },
      expected: [`main/${H2}/0001 stale-ttl`],
    },
    {
      name: 'combines every rule',
      snapshots: [
        snap('main', H1, 1),
        snap('main', H1, 2),
        snap('main', H1, 3),
        snap('main', H2, 1, 9 * DAY),
        snap('main', H3, 1, 2 * DAY),
        snap('main', H4, 1, 1 * DAY),
        snap('gone', H1, 1),
      ],
      config: { maxPerHead: 2, maxStaleGroups: 1 },
      expected: [
        `gone/${H1}/0001 orphan-worktree`,
        `main/${H1}/0001 max-per-head`,
        `main/${H2}/0001 stale-ttl`,
        `main/${H3}/0001 max-stale-groups`,
      ],
    },
    {
      name: 'skips everything while an operation is in progress',
      snapshots: [
        snap('main', H1, 1),
        snap('main', H1, 2),
        snap('main', H2, 1),
        snap('gone', H1, 1),
      ],
      input: { operationInProgress: 'rebase' },
      config: { maxPerHead: 1, maxStaleGroups: 0 },
      expected: [],
    },
  ])('$name', ({ snapshots, input, config, expected }) => {
    expect(
      plan({ snapshots, ...input, config: { ...DEFAULT_SNAPSHOT_CONFIG, ...config } }),
    ).toEqual(expected.sort());
  });

  it('carries the verified old sha for every deletion', () => {
    const [deletion] = planPrune({
      snapshots: [snap('gone', H1, 1)],
      currentWorktreeId: 'main',
      currentHead: H1,
      liveWorktreeIds: new Set(['main']),
      operationInProgress: null,
      now: NOW,
      config: DEFAULT_SNAPSHOT_CONFIG,
    }).deleteRefs;
    expect(deletion?.sha).toBe(`gone-${H1}-1`);
  });
});

describe('prune against a real repository', () => {
  let repo: TestRepo;

  const ctx = async (dir = repo.dir): Promise<RepoContext> => {
    const resolved = await resolveRepoContext(dir);
    if (!resolved) throw new Error('not a repo');
    return resolved;
  };

  const snapshotAt = async (content: string, dir = repo.dir, config?: SnapshotConfig) => {
    await fs.writeFile(join(dir, 'work.txt'), content);
    const result = await createSnapshot(await ctx(dir), {
      trigger: 'cli',
      config: config ?? { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [] },
    });
    if (result.status !== 'created') throw new Error(`expected created, got ${result.reason}`);
    return result;
  };

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('applies a plan in one transaction: one bad old value means nothing is deleted', async () => {
    const a = await snapshotAt('a');
    const b = await snapshotAt('b');
    const onWarning = vi.fn();
    const deleted = await applyPrune(
      await ctx(),
      {
        deleteRefs: [
          { ref: a.snapshot.ref, sha: a.snapshot.sha, reason: 'max-per-head' },
          { ref: b.snapshot.ref, sha: a.snapshot.sha, reason: 'max-per-head' },
        ],
      },
      { onWarning },
    );
    expect(deleted).toBe(0);
    expect(onWarning).toHaveBeenCalledOnce();
    expect(await listSnapshots(await ctx(), 'current')).toHaveLength(2);
  });

  it('applies a valid plan', async () => {
    const a = await snapshotAt('a');
    await snapshotAt('b');
    const deleted = await applyPrune(await ctx(), {
      deleteRefs: [{ ref: a.snapshot.ref, sha: a.snapshot.sha, reason: 'max-per-head' }],
    });
    expect(deleted).toBe(1);
    expect((await listSnapshots(await ctx(), 'current')).map((s) => s.seq)).toEqual([2]);
  });

  it('prunes the current group to maxPerHead after each creation', async () => {
    const config = { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [], maxPerHead: 2 };
    await snapshotAt('1', repo.dir, config);
    await snapshotAt('2', repo.dir, config);
    const third = await snapshotAt('3', repo.dir, config);
    expect(third.pruned).toBe(1);
    expect((await listSnapshots(await ctx(), 'current')).map((s) => s.seq)).toEqual([2, 3]);
  });

  it('keeps the stale group when HEAD moves, then prunes it with maxStaleGroups=0', async () => {
    const oldHead = await repo.headSha();
    await snapshotAt('before commit');
    await repo.commit('commit the work');
    await snapshotAt('after commit');

    const groups = await listSnapshots(await ctx(), 'worktree');
    expect(groups.map((s) => s.baseHeadSha)).toContain(oldHead);

    const pruned = await pruneSnapshots(await ctx(), {
      ...DEFAULT_SNAPSHOT_CONFIG,
      exclude: [],
      maxStaleGroups: 0,
    });
    expect(pruned).toBe(1);
    const remaining = await listSnapshots(await ctx(), 'worktree');
    expect(remaining.map((s) => s.baseHeadSha)).toEqual([await repo.headSha()]);
  });

  it('prunes stale groups past the TTL', async () => {
    await snapshotAt('before');
    await repo.commit('move');
    const pruned = await pruneSnapshots(
      await ctx(),
      { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [] },
      { now: Date.now() + 8 * DAY },
    );
    expect(pruned).toBe(1);
  });

  it('prunes nothing during an in-progress operation', async () => {
    await snapshotAt('before');
    await repo.commit('move');
    await fs.mkdir(join(repo.dir, '.git', 'rebase-merge'));
    expect(
      await pruneSnapshots(await ctx(), {
        ...DEFAULT_SNAPSHOT_CONFIG,
        exclude: [],
        maxStaleGroups: 0,
      }),
    ).toBe(0);
    expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(1);
  });

  it("prunes a removed worktree's refs as orphans, but not a live one's", async () => {
    const gone = await repo.addWorktree('gone', { detach: true });
    const kept = await repo.addWorktree('kept', { detach: true });
    await snapshotAt('in gone', gone.dir);
    await snapshotAt('in kept', kept.dir);
    await repo.git('worktree', 'remove', '--force', gone.dir);

    const pruned = await pruneSnapshots(await ctx(), { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [] });
    expect(pruned).toBe(1);
    expect((await listSnapshots(await ctx(), 'all')).map((s) => s.worktreeId)).toEqual(['wt-kept']);
  });

  it('treats a worktree deleted from disk as orphan unless it is locked', async () => {
    const deleted = await repo.addWorktree('deleted', { detach: true });
    const locked = await repo.addWorktree('locked', { detach: true });
    await snapshotAt('x', deleted.dir);
    await snapshotAt('y', locked.dir);
    await repo.git('worktree', 'lock', locked.dir);
    await fs.rm(deleted.dir, { recursive: true, force: true });
    await fs.rm(locked.dir, { recursive: true, force: true });

    const live = await listLiveWorktreeIds(await ctx());
    expect([...live].sort()).toEqual(['main', 'wt-locked']);
  });

  it('keeps a linked worktree named main separate when pruning from either checkout', async () => {
    const config = { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [], maxStaleGroups: 0 };
    await repo.git('checkout', '-q', '-b', 'develop');
    await repo.commit('develop moves ahead', { 'dev.txt': 'dev' });
    const linkedDir = join(repo.dir, '..', 'elsewhere', 'main');
    await repo.git('worktree', 'add', '-q', linkedDir, 'main');

    await snapshotAt('in main worktree');
    await snapshotAt('in linked main', linkedDir);
    // Different HEADs: before the fix, each side saw the other's group as stale.
    expect(await pruneSnapshots(await ctx(), config)).toBe(0);
    expect(await pruneSnapshots(await ctx(linkedDir), config)).toBe(0);
    expect((await listSnapshots(await ctx(), 'all')).map((s) => s.worktreeId).sort()).toEqual([
      'main',
      'wt-main',
    ]);
  });

  it('clears stale groups only, or every group of the worktree', async () => {
    await snapshotAt('old');
    await repo.commit('move');
    await snapshotAt('new');
    expect(await clearSnapshots(await ctx(), 'stale')).toBe(1);
    expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(1);
    expect(await clearSnapshots(await ctx(), 'worktree')).toBe(1);
    expect(await listSnapshots(await ctx(), 'worktree')).toEqual([]);
  });
});
