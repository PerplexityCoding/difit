import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { linkedWorktreeId, parseGitVersion, resolveRepoContext } from './repo-context.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

describe('parseGitVersion', () => {
  it.each([
    ['git version 2.56.0', [2, 56]],
    ['git version 2.39.3 (Apple Git-145)', [2, 39]],
    ['git version 2.45.1.windows.1', [2, 45]],
    ['git version 2.25.0\n', [2, 25]],
  ])('parses %j', (output, expected) => {
    expect(parseGitVersion(output)).toEqual(expected);
  });

  it('returns null for unexpected output', () => {
    expect(parseGitVersion('hub version 2.14')).toBeNull();
  });
});

describe('linkedWorktreeId', () => {
  it.each([
    ['feat-x', 'wt-feat-x'],
    ['main', 'wt-main'],
    ['main1', 'wt-main1'],
    ['wt-main', 'wt-wt-main'],
    ['Ünïcode', 'wt-Ünïcode'],
    ['my wt', 'wt-my%20wt'],
    ['v1.2', 'wt-v1%2E2'],
    ['x.lock', 'wt-x%2Elock'],
    ['a..b', 'wt-a%2E%2Eb'],
    ['100%', 'wt-100%25'],
    ['a@{b}', 'wt-a%40%7Bb%7D'],
    ['t~1^2:x?*[\\', 'wt-t%7E1%5E2%3Ax%3F%2A%5B%5C'],
    ['tab\there', 'wt-tab%09here'],
  ])('maps %j to %j', (name, expected) => {
    expect(linkedWorktreeId(name)).toBe(expected);
  });

  it('never produces the main worktree id and keeps distinct names distinct', () => {
    const names = ['main', 'main1', 'a b', 'a%20b', 'a-b', 'a.b', 'a%2Eb'];
    const ids = names.map(linkedWorktreeId);
    expect(ids).not.toContain('main');
    expect(new Set(ids).size).toBe(names.length);
  });

  it('produces valid ref name components', async () => {
    const { runGit } = await import('./git-exec.js');
    for (const name of ['my wt', 'a..b', 'x.lock', 'a@{b}', 't~1^2:x?*[\\', 'end.']) {
      await expect(
        runGit(['check-ref-format', `refs/difit/wip/${linkedWorktreeId(name)}/x/0001`], {
          cwd: tmpdir(),
        }),
      ).resolves.toBe('');
    }
  });
});

describe('resolveRepoContext', () => {
  let repo: TestRepo | null = null;

  afterEach(async () => {
    await repo?.cleanup();
    repo = null;
  });

  it('resolves a normal repository on a branch', async () => {
    repo = await createTestRepo({ commits: 2 });
    const ctx = await resolveRepoContext(repo.dir);
    expect(ctx).toEqual({
      toplevel: repo.dir,
      gitDir: join(repo.dir, '.git'),
      commonDir: join(repo.dir, '.git'),
      worktreeId: 'main',
      headSha: await repo.headSha(),
      branch: 'main',
      operationInProgress: null,
    });
  });

  it('resolves the toplevel and absolute dirs from a subdirectory', async () => {
    repo = await createTestRepo();
    await repo.writeFiles({ 'a/b/c.txt': 'x' });
    const ctx = await resolveRepoContext(join(repo.dir, 'a', 'b'));
    expect(ctx?.toplevel).toBe(repo.dir);
    expect(ctx?.gitDir).toBe(join(repo.dir, '.git'));
    expect(ctx?.commonDir).toBe(join(repo.dir, '.git'));
  });

  it('reports an unborn HEAD with its branch name', async () => {
    repo = await createTestRepo({ unborn: true });
    const ctx = await resolveRepoContext(repo.dir);
    expect(ctx?.headSha).toBeNull();
    expect(ctx?.branch).toBe('main');
    expect(ctx?.worktreeId).toBe('main');
  });

  it('reports a detached HEAD', async () => {
    repo = await createTestRepo({ commits: 2 });
    const first = await repo.git('rev-parse', 'HEAD~1');
    await repo.git('checkout', '-q', '--detach', first);
    const ctx = await resolveRepoContext(repo.dir);
    expect(ctx?.headSha).toBe(first);
    expect(ctx?.branch).toBeNull();
  });

  it('gives a linked worktree its own id and git dir but the shared common dir', async () => {
    repo = await createTestRepo();
    const worktree = await repo.addWorktree('feat-x');
    const ctx = await resolveRepoContext(worktree.dir);
    expect(ctx).toMatchObject({
      toplevel: worktree.dir,
      gitDir: join(repo.dir, '.git', 'worktrees', 'feat-x'),
      commonDir: join(repo.dir, '.git'),
      worktreeId: 'wt-feat-x',
      headSha: await repo.headSha(),
      branch: 'feat-x',
    });
  });

  it("gives a linked worktree named main an id distinct from the main worktree's", async () => {
    repo = await createTestRepo();
    await repo.git('checkout', '-q', '-b', 'develop');
    const mainDir = join(dirname(repo.dir), 'elsewhere', 'main');
    await repo.git('worktree', 'add', '-q', mainDir, 'main');

    expect((await resolveRepoContext(repo.dir))?.worktreeId).toBe('main');
    const linkedCtx = await resolveRepoContext(mainDir);
    expect(linkedCtx?.gitDir).toBe(join(repo.dir, '.git', 'worktrees', 'main'));
    expect(linkedCtx?.worktreeId).toBe('wt-main');
  });

  it('detects a rebase in progress (rebase-merge/)', async () => {
    repo = await createTestRepo();
    await fs.mkdir(join(repo.dir, '.git', 'rebase-merge'));
    expect((await resolveRepoContext(repo.dir))?.operationInProgress).toBe('rebase');
  });

  it('detects an am-style rebase (rebase-apply/)', async () => {
    repo = await createTestRepo();
    await fs.mkdir(join(repo.dir, '.git', 'rebase-apply'));
    expect((await resolveRepoContext(repo.dir))?.operationInProgress).toBe('rebase');
  });

  it.each([
    ['MERGE_HEAD', 'merge'],
    ['CHERRY_PICK_HEAD', 'cherry-pick'],
    ['REVERT_HEAD', 'revert'],
  ])('detects %s', async (marker, operation) => {
    repo = await createTestRepo();
    await fs.writeFile(join(repo.dir, '.git', marker), `${await repo.headSha()}\n`);
    expect((await resolveRepoContext(repo.dir))?.operationInProgress).toBe(operation);
  });

  it("scopes in-progress operations to the worktree's own git dir", async () => {
    repo = await createTestRepo();
    const worktree = await repo.addWorktree('wt');
    await fs.writeFile(join(repo.dir, '.git', 'MERGE_HEAD'), `${await repo.headSha()}\n`);
    expect((await resolveRepoContext(repo.dir))?.operationInProgress).toBe('merge');
    expect((await resolveRepoContext(worktree.dir))?.operationInProgress).toBeNull();
  });

  describe('outside a work tree', () => {
    const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
    let dir: string | null = null;

    afterEach(async () => {
      if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
      if (dir) await fs.rm(dir, { recursive: true, force: true });
      dir = null;
    });

    it('returns null for a plain directory', async () => {
      dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-not-a-repo-')));
      process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
      expect(await resolveRepoContext(dir)).toBeNull();
    });

    it('returns null for a directory that does not exist', async () => {
      expect(await resolveRepoContext(join(tmpdir(), 'difit-missing-dir-xyz'))).toBeNull();
    });

    it('returns null inside the .git directory', async () => {
      repo = await createTestRepo();
      expect(await resolveRepoContext(join(repo.dir, '.git'))).toBeNull();
    });
  });
});
