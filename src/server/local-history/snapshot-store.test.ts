import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { EMPTY_TREE_SHA } from '../../types/localHistory.js';

import { DEFAULT_SNAPSHOT_CONFIG, type SnapshotConfig } from './config.js';
import { resolveRepoContext, type RepoContext } from './repo-context.js';
import {
  createSnapshot,
  formatSnapshotMessage,
  listSnapshots,
  parseSnapshotRecords,
  parseSnapshotRef,
  sanitizeLabel,
  snapshotGroupPrefix,
  snapshotRef,
} from './snapshot-store.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

const HEAD = 'a'.repeat(40);
const SHA = 'b'.repeat(40);
const TREE = 'c'.repeat(40);

const config = (overrides: Partial<SnapshotConfig> = {}): SnapshotConfig => ({
  ...DEFAULT_SNAPSHOT_CONFIG,
  exclude: [],
  ...overrides,
});

function record(fields: {
  ref?: string;
  sha?: string;
  tree?: string;
  parent?: string;
  unix?: string;
  subject?: string;
  body?: string;
}): string {
  return `${[
    fields.ref ?? snapshotRef('main', HEAD, 1),
    fields.sha ?? SHA,
    fields.tree ?? TREE,
    fields.parent ?? HEAD,
    fields.unix ?? '1700000000',
    fields.subject ?? 'difit wip #1',
    fields.body ?? 'Difit-Snapshot: 1\nDifit-Trigger: stop\n',
  ].join('\0')}\x1e\n`;
}

describe('ref helpers', () => {
  it('builds zero-padded refs per worktree and head', () => {
    expect(snapshotRef('main', HEAD, 4)).toBe(`refs/difit/wip/main/${HEAD}/0004`);
    expect(snapshotRef('feat-x', null, 12345)).toBe('refs/difit/wip/feat-x/unborn/12345');
    expect(snapshotGroupPrefix('main', null)).toBe('refs/difit/wip/main/unborn/');
  });

  it('parses refs back, numerically', () => {
    expect(parseSnapshotRef(`refs/difit/wip/main/${HEAD}/0004`)).toEqual({
      worktreeId: 'main',
      headSha: HEAD,
      seq: 4,
    });
    expect(parseSnapshotRef('refs/difit/wip/wt/unborn/10000')).toEqual({
      worktreeId: 'wt',
      headSha: null,
      seq: 10000,
    });
  });

  it.each([
    'refs/heads/main',
    `refs/difit/wip/main/${HEAD}`,
    `refs/difit/wip/main/${HEAD}/abc`,
    `refs/difit/wip/main/${HEAD}/0000`,
    'refs/difit/wip/main/not-a-sha/0001',
    `refs/difit/wip/main/${HEAD}/0001/extra`,
  ])('rejects %s', (ref) => {
    expect(parseSnapshotRef(ref)).toBeNull();
  });
});

describe('sanitizeLabel', () => {
  it('keeps the first non-empty line, collapses whitespace and strips control characters', () => {
    expect(sanitizeLabel('\n  refactor\tthe\u0007 parser  \nsecond line')).toBe(
      'refactor the parser',
    );
  });

  it('truncates to 80 characters with an ellipsis, counting code points', () => {
    const label = sanitizeLabel('é'.repeat(100));
    expect(Array.from(label ?? '')).toHaveLength(80);
    expect(label?.endsWith('…')).toBe(true);
    expect(sanitizeLabel('🙂'.repeat(80))).toBe('🙂'.repeat(80));
  });

  it('returns null for empty input', () => {
    expect(sanitizeLabel('')).toBeNull();
    expect(sanitizeLabel(' \n\t ')).toBeNull();
    expect(sanitizeLabel(undefined)).toBeNull();
  });
});

describe('formatSnapshotMessage', () => {
  it('writes the subject and trailers', () => {
    expect(
      formatSnapshotMessage({
        seq: 4,
        label: 'refactor the parser',
        trigger: 'stop',
        sessionId: '6f1c',
        skippedFiles: 2,
      }),
    ).toBe(
      'difit wip #4: refactor the parser\n\nDifit-Snapshot: 1\nDifit-Trigger: stop\nDifit-Session: 6f1c\nDifit-Skipped-Files: 2\n',
    );
  });

  it('omits the label, session and skipped count when absent', () => {
    expect(
      formatSnapshotMessage({
        seq: 1,
        label: null,
        trigger: 'cli',
        sessionId: null,
        skippedFiles: 0,
      }),
    ).toBe('difit wip #1\n\nDifit-Snapshot: 1\nDifit-Trigger: cli\n');
  });
});

describe('parseSnapshotRecords', () => {
  it('parses a full record', () => {
    expect(
      parseSnapshotRecords(
        record({
          subject: 'difit wip #1: fix: handle “quotes” — and colons: ok 🙂',
          body: 'Difit-Snapshot: 1\nDifit-Trigger: prompt\nDifit-Session: s-1\nDifit-Skipped-Files: 3\n',
        }),
      ),
    ).toEqual([
      {
        ref: snapshotRef('main', HEAD, 1),
        sha: SHA,
        shortSha: 'bbbbbbb',
        treeSha: TREE,
        baseHeadSha: HEAD,
        worktreeId: 'main',
        seq: 1,
        label: 'fix: handle “quotes” — and colons: ok 🙂',
        trigger: 'prompt',
        sessionId: 's-1',
        createdAt: '2023-11-14T22:13:20.000Z',
        skippedFiles: 3,
      },
    ]);
  });

  it('defaults missing trailers', () => {
    const [snapshot] = parseSnapshotRecords(record({ body: 'Difit-Snapshot: 1\n' }));
    expect(snapshot).toMatchObject({
      trigger: 'cli',
      sessionId: null,
      skippedFiles: 0,
      label: null,
    });
  });

  it('maps an unknown trigger to cli', () => {
    const [snapshot] = parseSnapshotRecords(
      record({ body: 'Difit-Snapshot: 1\nDifit-Trigger: cron\n' }),
    );
    expect(snapshot?.trigger).toBe('cli');
  });

  it('ignores commits without a Difit-Snapshot trailer or with another version', () => {
    expect(parseSnapshotRecords(record({ body: 'just a commit\n' }))).toEqual([]);
    expect(parseSnapshotRecords(record({ body: 'Difit-Snapshot: 2\n' }))).toEqual([]);
  });

  it('ignores refs outside the snapshot layout', () => {
    expect(parseSnapshotRecords(record({ ref: 'refs/difit/wip/main/oops' }))).toEqual([]);
  });

  it('parses several records and an unborn group (no parent)', () => {
    const output =
      record({}) +
      record({ ref: 'refs/difit/wip/wt/unborn/0002', parent: '', subject: 'difit wip #2' });
    const snapshots = parseSnapshotRecords(output);
    expect(snapshots.map((s) => [s.worktreeId, s.seq, s.baseHeadSha])).toEqual([
      ['main', 1, HEAD],
      ['wt', 2, null],
    ]);
  });

  it('returns an empty list for empty output', () => {
    expect(parseSnapshotRecords('')).toEqual([]);
  });
});

describe('snapshots in a real repository', () => {
  let repo: TestRepo;

  const ctx = async (dir = repo.dir): Promise<RepoContext> => {
    const resolved = await resolveRepoContext(dir);
    if (!resolved) throw new Error('not a repo');
    return resolved;
  };

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('creates a snapshot commit whose parent is HEAD and whose tree is the working tree', async () => {
    await repo.writeFiles({ 'file1.txt': 'changed\n', 'new.txt': 'new\n' });
    const result = await createSnapshot(await ctx(), {
      trigger: 'cli',
      label: 'first try',
      config: config(),
    });

    expect(result.status).toBe('created');
    if (result.status !== 'created') return;
    const head = await repo.headSha();
    const { snapshot } = result;
    expect(snapshot).toMatchObject({
      ref: snapshotRef('main', head, 1),
      baseHeadSha: head,
      worktreeId: 'main',
      seq: 1,
      label: 'first try',
      trigger: 'cli',
      sessionId: null,
      skippedFiles: 0,
    });
    expect(snapshot.shortSha).toBe(snapshot.sha.slice(0, 7));
    expect(await repo.git('rev-parse', snapshot.ref)).toBe(snapshot.sha);
    expect(await repo.git('rev-parse', `${snapshot.sha}^`)).toBe(head);
    expect(await repo.git('show', `${snapshot.sha}:new.txt`)).toBe('new');
    expect(await repo.git('log', '-1', '--format=%an <%ae>|%cn <%ce>', snapshot.sha)).toBe(
      'difit <difit@localhost>|difit <difit@localhost>',
    );

    expect(await listSnapshots(await ctx(), 'current')).toEqual([snapshot]);
  });

  it('skips with clean when the group is empty and the tree equals HEAD', async () => {
    expect(await createSnapshot(await ctx(), { trigger: 'cli', config: config() })).toEqual({
      status: 'skipped',
      reason: 'clean',
    });
  });

  it('skips with unchanged when the tree equals the latest snapshot', async () => {
    await repo.writeFiles({ 'a.txt': 'a' });
    await createSnapshot(await ctx(), { trigger: 'stop', config: config() });
    expect(await createSnapshot(await ctx(), { trigger: 'prompt', config: config() })).toEqual({
      status: 'skipped',
      reason: 'unchanged',
      detail: '#1',
    });
  });

  it('snapshots a return to the HEAD state once the group is not empty', async () => {
    await repo.writeFiles({ 'a.txt': 'a' });
    await createSnapshot(await ctx(), { trigger: 'stop', config: config() });
    await repo.writeFiles({ 'a.txt': null });
    const result = await createSnapshot(await ctx(), { trigger: 'stop', config: config() });
    expect(result.status).toBe('created');
  });

  it('stores trigger, session and the skipped-file count, and reports skipped paths', async () => {
    await repo.writeFiles({ 'big.bin': 'x'.repeat(2048), 'small.txt': 's' });
    const result = await createSnapshot(await ctx(), {
      trigger: 'prompt',
      sessionId: 'session-1',
      label: 'line one\nline two',
      config: config({ maxFileSize: 1024 }),
    });
    expect(result).toMatchObject({ status: 'created', skippedPaths: ['big.bin'] });
    const [listed] = await listSnapshots(await ctx(), 'current');
    expect(listed).toMatchObject({
      trigger: 'prompt',
      sessionId: 'session-1',
      label: 'line one',
      skippedFiles: 1,
    });
  });

  it('numbers snapshots and never reuses a seq after older ones are deleted', async () => {
    for (const content of ['1', '2', '3']) {
      await repo.writeFiles({ 'a.txt': content });
      await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    }
    const head = await repo.headSha();
    await repo.git('update-ref', '-d', snapshotRef('main', head, 1));
    await repo.writeFiles({ 'a.txt': '4' });
    const result = await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    expect(result.status === 'created' && result.snapshot.seq).toBe(4);
    expect((await listSnapshots(await ctx(), 'current')).map((s) => s.seq)).toEqual([2, 3, 4]);
  });

  it('sorts seq numerically past 9999', async () => {
    await repo.writeFiles({ 'a.txt': 'x' });
    const created = await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    if (created.status !== 'created') throw new Error('expected created');
    const head = await repo.headSha();
    await repo.git('update-ref', snapshotRef('main', head, 9999), created.snapshot.sha);
    await repo.git('update-ref', snapshotRef('main', head, 10000), created.snapshot.sha);
    expect((await listSnapshots(await ctx(), 'current')).map((s) => s.seq)).toEqual([
      1, 9999, 10000,
    ]);
  });

  it('creates parentless snapshots in the unborn group', async () => {
    const unborn = await createTestRepo({ unborn: true });
    try {
      const unbornCtx = await ctx(unborn.dir);
      expect(await createSnapshot(unbornCtx, { trigger: 'cli', config: config() })).toEqual({
        status: 'skipped',
        reason: 'clean',
      });
      await unborn.writeFiles({ 'first.txt': 'hello' });
      const result = await createSnapshot(unbornCtx, { trigger: 'cli', config: config() });
      expect(result).toMatchObject({
        status: 'created',
        snapshot: { ref: 'refs/difit/wip/main/unborn/0001', baseHeadSha: null },
      });
      if (result.status !== 'created') return;
      expect(await unborn.git('rev-list', '--parents', '-1', result.snapshot.sha)).toBe(
        result.snapshot.sha,
      );
      expect(result.snapshot.treeSha).not.toBe(EMPTY_TREE_SHA);
      expect(await listSnapshots(unbornCtx, 'current')).toHaveLength(1);
    } finally {
      await unborn.cleanup();
    }
  });

  it('groups by the detached commit sha', async () => {
    const first = await repo.headSha();
    await repo.commit('second', { 'b.txt': 'b' });
    await repo.git('checkout', '-q', '--detach', first);
    await repo.writeFiles({ 'a.txt': 'a' });
    const result = await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    expect(result).toMatchObject({
      status: 'created',
      snapshot: { ref: snapshotRef('main', first, 1), baseHeadSha: first },
    });
  });

  it('keeps worktrees on the same HEAD in separate groups', async () => {
    const worktree = await repo.addWorktree('wt', { detach: true });
    await repo.writeFiles({ 'a.txt': 'main' });
    await worktree.writeFiles({ 'a.txt': 'wt' });
    await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    await createSnapshot(await ctx(worktree.dir), { trigger: 'cli', config: config() });
    const [mainSnapshot] = await listSnapshots(await ctx(), 'current');
    const [wtSnapshot] = await listSnapshots(await ctx(worktree.dir), 'current');
    expect(mainSnapshot?.worktreeId).toBe('main');
    expect(wtSnapshot?.worktreeId).toBe('wt-wt');
    expect(mainSnapshot?.seq).toBe(1);
    expect(wtSnapshot?.seq).toBe(1);
    expect(await listSnapshots(await ctx(), 'all')).toHaveLength(2);
  });

  it('lists every group of the worktree with scope worktree', async () => {
    await repo.writeFiles({ 'a.txt': '1' });
    await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    await repo.commit('move head');
    await repo.writeFiles({ 'a.txt': '2' });
    await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    expect(await listSnapshots(await ctx(), 'current')).toHaveLength(1);
    expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(2);
  });

  it('ignores refs under refs/difit/wip that point at foreign commits', async () => {
    const head = await repo.headSha();
    await repo.git('update-ref', snapshotRef('main', head, 1), head);
    expect(await listSnapshots(await ctx(), 'all')).toEqual([]);
  });

  it('succeeds with commit.gpgSign=true and a failing gpg.program', async () => {
    await repo.git('config', 'commit.gpgSign', 'true');
    await repo.git('config', 'gpg.program', 'false');
    await repo.writeFiles({ 'a.txt': 'a' });
    const result = await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    expect(result.status).toBe('created');
  });

  it('succeeds without a user identity and with user.useConfigOnly', async () => {
    await repo.git('config', '--unset', 'user.name');
    await repo.git('config', '--unset', 'user.email');
    await repo.git('config', 'user.useConfigOnly', 'true');
    await repo.writeFiles({ 'a.txt': 'a' });
    const result = await createSnapshot(await ctx(), { trigger: 'cli', config: config() });
    expect(result.status).toBe('created');
  });

  it('skips during an in-progress operation', async () => {
    await repo.writeFiles({ '.git/MERGE_HEAD': `${await repo.headSha()}\n`, 'a.txt': 'a' });
    expect(await createSnapshot(await ctx(), { trigger: 'cli', config: config() })).toEqual({
      status: 'skipped',
      reason: 'operation-in-progress',
      detail: 'merge in progress',
    });
  });

  it('skips with too-many-untracked when over the limit', async () => {
    await repo.writeFiles({ 'a.txt': 'a', 'b.txt': 'b' });
    expect(
      await createSnapshot(await ctx(), {
        trigger: 'cli',
        config: config({ maxUntrackedFiles: 1 }),
      }),
    ).toMatchObject({ status: 'skipped', reason: 'too-many-untracked' });
  });

  it('skips with disabled in hook mode unless enabled, and ignores the flag otherwise', async () => {
    await repo.writeFiles({ 'a.txt': 'a' });
    expect(
      await createSnapshot(await ctx(), { trigger: 'stop', hookMode: true, config: config() }),
    ).toEqual({ status: 'skipped', reason: 'disabled' });
    expect((await createSnapshot(await ctx(), { trigger: 'cli', config: config() })).status).toBe(
      'created',
    );
    await repo.writeFiles({ 'a.txt': 'b' });
    await repo.git('config', 'difit.snapshot.enabled', 'true');
    expect((await createSnapshot(await ctx(), { trigger: 'stop', hookMode: true })).status).toBe(
      'created',
    );
  });

  it('resolves two parallel creations to one created and one unchanged, with no lost ref', async () => {
    await repo.writeFiles({ 'a.txt': 'parallel' });
    const [c1, c2] = await Promise.all([ctx(), ctx()]);
    const results = await Promise.all([
      createSnapshot(c1, { trigger: 'stop', config: config() }),
      createSnapshot(c2, { trigger: 'cli', config: config() }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['created', 'skipped']);
    expect(results.find((r) => r.status === 'skipped')).toMatchObject({ reason: 'unchanged' });
    const listed = await listSnapshots(await ctx(), 'current');
    expect(listed).toHaveLength(1);
    const created = results.find((r) => r.status === 'created');
    expect(created?.status === 'created' && created.snapshot.sha).toBe(listed[0]?.sha);
  });

  it('keeps seq order intact when four creators race on top of an existing snapshot', async () => {
    await repo.writeFiles({ 'a.txt': 'one' });
    expect((await createSnapshot(await ctx(), { trigger: 'stop', config: config() })).status).toBe(
      'created',
    );
    await repo.writeFiles({ 'a.txt': 'two' });
    const results = await Promise.all(
      Array.from({ length: 4 }, async () =>
        createSnapshot(await ctx(), { trigger: 'cli', config: config() }),
      ),
    );
    expect(results.filter((r) => r.status === 'created')).toHaveLength(1);
    expect((await listSnapshots(await ctx(), 'current')).map((s) => s.seq)).toEqual([1, 2]);
  });
});
