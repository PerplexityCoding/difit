import { promises as fs } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitDiffParser } from '../git-diff.js';

import { DEFAULT_SNAPSHOT_CONFIG } from './config.js';
import { createLiveTreeProvider } from './live-tree.js';
import { resolveRepoContext } from './repo-context.js';
import { createSnapshot } from './snapshot-store.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

describe('createLiveTreeProvider', () => {
  let repo: TestRepo;
  let clock: number;

  const provider = (overrides: Partial<Parameters<typeof createLiveTreeProvider>[0]> = {}) =>
    createLiveTreeProvider({ ctx: { toplevel: repo.dir }, now: () => clock, ...overrides });

  const treeOf = async (sha: string | null, path: string) =>
    sha ? repo.git('ls-tree', '--name-only', sha, '--', path) : '';

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
    clock = 1_000_000;
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('builds a tree that includes untracked files', async () => {
    await repo.writeFiles({ 'new.txt': 'new' });
    const state = await provider().get();
    expect(state).toMatchObject({ untrackedIncluded: true, warning: null, skippedFiles: 0 });
    expect(await treeOf(state.treeSha, 'new.txt')).toBe('new.txt');
  });

  it('memoises for 1 s and rebuilds after the TTL or an invalidation', async () => {
    const live = provider();
    await repo.writeFiles({ 'a.txt': '1' });
    const first = await live.get();

    await repo.writeFiles({ 'a.txt': '2' });
    expect((await live.get()).treeSha).toBe(first.treeSha);

    clock += 1000;
    const afterTtl = await live.get();
    expect(afterTtl.treeSha).not.toBe(first.treeSha);

    await repo.writeFiles({ 'a.txt': '3' });
    live.invalidate();
    expect((await live.get()).treeSha).not.toBe(afterTtl.treeSha);
  });

  it('shares one build between concurrent calls', async () => {
    const readConfig = vi.fn(async () => DEFAULT_SNAPSHOT_CONFIG);
    const live = provider({ readConfig });
    const [a, b] = await Promise.all([live.get(), live.resolveTree()]);
    expect(b).toBe(a.treeSha);
    expect(readConfig).toHaveBeenCalledTimes(1);
  });

  it('falls back with a warning when there are too many untracked files', async () => {
    await repo.git('config', 'difit.snapshot.maxUntrackedFiles', '1');
    await repo.writeFiles({ 'data/1': '1', 'data/2': '2' });
    const onWarning = vi.fn();
    const live = provider({ onWarning });
    expect(await live.get()).toEqual({
      treeSha: null,
      untrackedIncluded: false,
      warning:
        'untracked files are not shown: 2 untracked files exceed difit.snapshot.maxUntrackedFiles (1); biggest: data/ (2)',
      skippedFiles: 0,
    });
    expect(await live.resolveTree()).toBeNull();
    // An expected limit, not an error: nothing logged.
    expect(onWarning).not.toHaveBeenCalled();
  });

  it('falls back and logs once when the build fails', async () => {
    await fs.writeFile(join(repo.dir, '.git', 'index'), 'corrupt index');
    const onWarning = vi.fn();
    const live = provider({ onWarning });
    const state = await live.get();
    expect(state.treeSha).toBeNull();
    expect(state.untrackedIncluded).toBe(false);
    expect(state.warning).toMatch(/^untracked files are not shown: /);
    live.invalidate();
    await expect(live.resolveTree()).resolves.toBeNull();
    expect(onWarning).toHaveBeenCalledTimes(1);
  });

  it('counts untracked files left out by the size limit', async () => {
    await repo.git('config', 'difit.snapshot.maxFileSize', '1k');
    await repo.writeFiles({ 'big.bin': 'x'.repeat(2048) });
    expect(await provider().get()).toMatchObject({ untrackedIncluded: true, skippedFiles: 1 });
  });
});

describe('GitDiffParser with the live tree resolver', () => {
  let repo: TestRepo;

  const statuses = (files: Array<{ path: string; status: string }>) =>
    Object.fromEntries(files.map((file) => [file.path, file.status]));

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('shows new untracked files as added for HEAD → .', async () => {
    await repo.writeFiles({ 'file1.txt': 'changed\n', 'new.txt': 'new\n' });
    const parser = new GitDiffParser(repo.dir);
    const live = createLiveTreeProvider({ ctx: { toplevel: repo.dir } });
    parser.setLiveTreeResolver(live.resolveTree);

    const diff = await parser.parseDiff({ baseCommitish: 'HEAD', targetCommitish: '.' });
    expect(statuses(diff.files)).toEqual({ 'file1.txt': 'modified', 'new.txt': 'added' });
    expect(diff.targetCommitish).toBe('.');
  });

  it('does not show a snapshotted untracked file as deleted for snapshot → .', async () => {
    await repo.writeFiles({ 'new.txt': 'new\n' });
    const ctx = await resolveRepoContext(repo.dir);
    if (!ctx) throw new Error('not a repo');
    const result = await createSnapshot(ctx, { trigger: 'cli' });
    if (result.status !== 'created') throw new Error(`snapshot ${result.reason}`);
    await repo.writeFiles({ 'file1.txt': 'changed\n' });

    const parser = new GitDiffParser(repo.dir);
    const selection = { baseCommitish: result.snapshot.sha, targetCommitish: '.' };

    // Without the resolver, `git diff <snapshot>` can't see untracked files.
    const plain = await parser.parseDiff(selection);
    expect(statuses(plain.files)).toEqual({ 'file1.txt': 'modified', 'new.txt': 'deleted' });

    parser.setLiveTreeResolver(createLiveTreeProvider({ ctx: { toplevel: repo.dir } }).resolveTree);
    const live = await parser.parseDiff(selection);
    expect(statuses(live.files)).toEqual({ 'file1.txt': 'modified' });
  });

  it('keeps the plain behaviour when the provider falls back', async () => {
    await repo.git('config', 'difit.snapshot.maxUntrackedFiles', '0');
    await repo.writeFiles({ 'file1.txt': 'changed\n', 'new.txt': 'new\n' });
    const parser = new GitDiffParser(repo.dir);
    parser.setLiveTreeResolver(createLiveTreeProvider({ ctx: { toplevel: repo.dir } }).resolveTree);
    const diff = await parser.parseDiff({ baseCommitish: 'HEAD', targetCommitish: '.' });
    expect(statuses(diff.files)).toEqual({ 'file1.txt': 'modified' });
  });
});
