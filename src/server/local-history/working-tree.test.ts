import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DEFAULT_SNAPSHOT_CONFIG, type SnapshotConfig } from './config.js';
import { createTestRepo, type TestRepo } from './test-repo.js';
import { buildWorkingTree, countTopDirectories, TooManyUntrackedError } from './working-tree.js';

const config = (overrides: Partial<SnapshotConfig> = {}): SnapshotConfig => ({
  ...DEFAULT_SNAPSHOT_CONFIG,
  exclude: [],
  ...overrides,
});

async function treeFiles(repo: TestRepo, treeSha: string): Promise<string[]> {
  const out = await repo.git('ls-tree', '-r', '-z', '--name-only', treeSha);
  return out.split('\0').filter(Boolean).sort();
}

async function treeFile(repo: TestRepo, treeSha: string, path: string): Promise<string> {
  return repo.git('cat-file', 'blob', `${treeSha}:${path}`);
}

interface RepoState {
  index: Buffer | null;
  stash: string;
  refs: string;
  status: string;
}

async function captureState(repo: TestRepo): Promise<RepoState> {
  // status may refresh the index's stat cache; let it settle before reading bytes.
  const status = await repo.git('status', '--porcelain=v2', '--untracked-files=all');
  const index = await fs.readFile(join(repo.dir, '.git', 'index')).catch(() => null);
  return {
    index,
    stash: await repo.git('stash', 'list'),
    refs: await repo.git('for-each-ref', 'refs/heads', 'refs/tags', 'refs/stash'),
    status,
  };
}

describe('countTopDirectories', () => {
  it('groups by first path segment, largest first, root files under ./', () => {
    expect(
      countTopDirectories(['data/a', 'data/b', 'data/c/d', '.venv/x', 'root.txt', 'y/z']),
    ).toEqual([
      { path: 'data/', count: 3 },
      { path: './', count: 1 },
      { path: '.venv/', count: 1 },
      { path: 'y/', count: 1 },
    ]);
  });

  it('keeps at most 5 entries', () => {
    const paths = ['a', 'b', 'c', 'd', 'e', 'f'].map((d) => `${d}/file`);
    expect(countTopDirectories(paths)).toHaveLength(5);
  });
});

describe('buildWorkingTree', () => {
  let repo: TestRepo;

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 0, unborn: true });
    await repo.commit('initial', {
      'tracked.txt': 'tracked v1\n',
      'staged.txt': 'staged v1\n',
      'deleted.txt': 'to be deleted\n',
      'renamed-from.txt': 'rename me\n',
      '.gitignore': 'ignored.log\nbuild/\n',
    });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('captures tracked, staged, intent-to-add, deleted, renamed and untracked files', async () => {
    await repo.writeFiles({
      'tracked.txt': 'tracked v2\n',
      'staged.txt': 'staged v2\n',
      'ita.txt': 'intent to add\n',
      'untracked.txt': 'new file\n',
      'dir/deep/untracked.txt': 'deep\n',
      'ignored.log': 'ignored\n',
      'build/out.js': 'ignored dir\n',
    });
    await repo.git('add', 'staged.txt');
    await repo.writeFiles({ 'staged.txt': 'staged v3 (unstaged on top)\n' });
    await repo.git('add', '-N', 'ita.txt');
    await repo.git('rm', '-q', 'deleted.txt');
    await repo.git('mv', 'renamed-from.txt', 'renamed-to.txt');

    const { treeSha, skippedFiles } = await buildWorkingTree({ toplevel: repo.dir }, config());

    expect(skippedFiles).toEqual([]);
    expect(await treeFiles(repo, treeSha)).toEqual([
      '.gitignore',
      'dir/deep/untracked.txt',
      'ita.txt',
      'renamed-to.txt',
      'staged.txt',
      'tracked.txt',
      'untracked.txt',
    ]);
    expect(await treeFile(repo, treeSha, 'tracked.txt')).toBe('tracked v2');
    expect(await treeFile(repo, treeSha, 'staged.txt')).toBe('staged v3 (unstaged on top)');
    expect(await treeFile(repo, treeSha, 'ita.txt')).toBe('intent to add');
  });

  it('sees a same-size rewrite in the same second as the last index write (racy git)', async () => {
    // Make the entry "racily clean": its mtime equals the index file's mtime,
    // size and inode are unchanged, and ctime is ignored. git must then compare
    // contents, which only happens if the copied index keeps the original mtime.
    await repo.git('config', 'core.trustctime', 'false');
    const past = new Date(Date.now() - 60_000);
    const file = join(repo.dir, 'tracked.txt');
    await fs.utimes(file, past, past);
    await repo.git('add', 'tracked.txt');
    await fs.writeFile(file, 'tracked v9\n');
    await fs.utimes(file, past, past);
    await fs.utimes(join(repo.dir, '.git', 'index'), past, past);

    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    expect(await treeFile(repo, treeSha, 'tracked.txt')).toBe('tracked v9');
  });

  it('records unstaged deletions', async () => {
    await fs.rm(join(repo.dir, 'deleted.txt'));
    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    expect(await treeFiles(repo, treeSha)).not.toContain('deleted.txt');
  });

  it('returns HEAD^{tree} for a clean working tree', async () => {
    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    expect(treeSha).toBe(await repo.git('rev-parse', 'HEAD^{tree}'));
  });

  it('leaves the index, stash, refs and status untouched', async () => {
    await repo.git('tag', 'v1');
    await repo.writeFiles({ 'stashed.txt': 'x' });
    await repo.git('stash', 'push', '-q', '--include-untracked', '--', 'stashed.txt');
    await repo.writeFiles({
      'tracked.txt': 'tracked v2\n',
      'staged.txt': 'staged v2\n',
      'ita.txt': 'ita\n',
      'untracked.txt': 'u\n',
    });
    await repo.git('add', 'staged.txt');
    await repo.git('add', '-N', 'ita.txt');
    await fs.rm(join(repo.dir, 'deleted.txt'));

    const before = await captureState(repo);
    await buildWorkingTree({ toplevel: repo.dir }, config());
    const after = await captureState(repo);

    expect(before.index).not.toBeNull();
    expect(after.index?.equals(before.index ?? Buffer.alloc(0))).toBe(true);
    expect(after.stash).toBe(before.stash);
    expect(after.stash).not.toBe('');
    expect(after.refs).toBe(before.refs);
    expect(after.status).toBe(before.status);
    expect(await fs.readFile(join(repo.dir, 'tracked.txt'), 'utf8')).toBe('tracked v2\n');
  });

  it('skips untracked files over maxFileSize and reports them', async () => {
    await repo.writeFiles({ 'big.bin': 'x'.repeat(2048), 'small.txt': 'ok' });
    const { treeSha, skippedFiles } = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ maxFileSize: 1024 }),
    );
    expect(skippedFiles).toEqual(['big.bin']);
    const files = await treeFiles(repo, treeSha);
    expect(files).toContain('small.txt');
    expect(files).not.toContain('big.bin');
  });

  it('keeps tracked files over maxFileSize (the limit only applies to untracked files)', async () => {
    await repo.writeFiles({ 'tracked.txt': 'y'.repeat(2048) });
    const { treeSha, skippedFiles } = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ maxFileSize: 1024 }),
    );
    expect(skippedFiles).toEqual([]);
    expect(await treeFile(repo, treeSha, 'tracked.txt')).toHaveLength(2048);
  });

  it('leaves out nested repositories instead of recording a gitlink', async () => {
    await repo.writeFiles({ 'nested/file.txt': 'inner' });
    await repo.git('-C', 'nested', 'init', '-q');
    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    const entries = await repo.git('ls-tree', '-r', treeSha);
    expect(entries).not.toContain('nested');
    expect(entries).not.toContain('160000');
  });

  it('treats filenames as literal paths, not pathspec magic', async () => {
    await repo.writeFiles({ '*.txt': 'star', 'big.txt': 'z'.repeat(2048) });
    const { treeSha, skippedFiles } = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ maxFileSize: 1024 }),
    );
    expect(skippedFiles).toEqual(['big.txt']);
    const files = await treeFiles(repo, treeSha);
    expect(files).toContain('*.txt');
    expect(files).not.toContain('big.txt');
  });

  it('applies difit.snapshot.exclude to untracked files only', async () => {
    await repo.commit('track a data file', { 'data/tracked.csv': 't' });
    await repo.writeFiles({
      '.env.local': 'SECRET=1',
      'data/a.csv': '1',
      'data/b.csv': '2',
      'keep.txt': 'keep',
    });
    const { treeSha } = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ exclude: ['.env*', 'data/'] }),
    );
    const files = await treeFiles(repo, treeSha);
    expect(files).toContain('keep.txt');
    expect(files).toContain('data/tracked.csv');
    expect(files).not.toContain('.env.local');
    expect(files).not.toContain('data/a.csv');
  });

  it('accepts exclude pathspecs that already use long-form magic', async () => {
    await repo.writeFiles({ 'sub/.env': 'x', 'keep.txt': 'k' });
    const { treeSha } = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ exclude: [':(glob)**/.env'] }),
    );
    const files = await treeFiles(repo, treeSha);
    expect(files).toContain('keep.txt');
    expect(files).not.toContain('sub/.env');
  });

  it('throws TooManyUntrackedError with the top-level breakdown', async () => {
    await repo.writeFiles({
      'data/1': '1',
      'data/2': '2',
      'data/3': '3',
      'logs/1': '1',
      'root.txt': 'r',
    });
    const error: unknown = await buildWorkingTree(
      { toplevel: repo.dir },
      config({ maxUntrackedFiles: 4 }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(TooManyUntrackedError);
    const tooMany = error as TooManyUntrackedError;
    expect(tooMany.count).toBe(5);
    expect(tooMany.limit).toBe(4);
    expect(tooMany.topDirectories[0]).toEqual({ path: 'data/', count: 3 });
    expect(tooMany.message).toBe(
      '5 untracked files exceed difit.snapshot.maxUntrackedFiles (4); biggest: data/ (3), ./ (1), logs/ (1)',
    );
  });

  it('does not count excluded or ignored files against the limit', async () => {
    await repo.writeFiles({ 'build/1': '1', 'build/2': '2', 'data/1': '1', 'keep.txt': 'k' });
    await expect(
      buildWorkingTree(
        { toplevel: repo.dir },
        config({ maxUntrackedFiles: 1, exclude: ['data/'] }),
      ),
    ).resolves.toMatchObject({ skippedFiles: [] });
  });

  it('removes its temporary index directory', async () => {
    const savedTmp = process.env.TMPDIR;
    const privateTmp = await fs.mkdtemp(join(tmpdir(), 'difit-private-tmp-'));
    process.env.TMPDIR = privateTmp;
    try {
      await repo.writeFiles({ 'untracked.txt': 'u' });
      await buildWorkingTree({ toplevel: repo.dir }, config());
      expect(await fs.readdir(privateTmp)).toEqual([]);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      await fs.rm(privateTmp, { recursive: true, force: true });
    }
  });
});

describe('buildWorkingTree on an unborn repository', () => {
  let repo: TestRepo;

  beforeEach(async () => {
    repo = await createTestRepo({ unborn: true });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('works without an index file', async () => {
    await repo.writeFiles({ 'first.txt': 'hello' });
    await expect(fs.access(join(repo.dir, '.git', 'index'))).rejects.toThrow();
    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    expect(await treeFiles(repo, treeSha)).toEqual(['first.txt']);
    await expect(fs.access(join(repo.dir, '.git', 'index'))).rejects.toThrow();
  });

  it('returns the empty tree for an empty working tree', async () => {
    const { treeSha } = await buildWorkingTree({ toplevel: repo.dir }, config());
    expect(treeSha).toBe('4b825dc642cb6eb9a060e54bf8d69288fbee4904');
  });
});
