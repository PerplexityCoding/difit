/**
 * Test-only helper: throwaway git repositories and worktrees in os.tmpdir().
 * Imported by `*.test.ts` files only.
 */
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { runGit } from './git-exec.js';

/**
 * Keeps the developer's global and system git config (hooks paths, signing,
 * default branch, aliases…) out of the tests. Applied to `process.env` so the
 * code under test, which inherits the environment, sees the same isolation.
 */
function isolateGitConfig(): void {
  process.env.GIT_CONFIG_GLOBAL = '/dev/null';
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.GIT_CONFIG_PARAMETERS;
  delete process.env.GIT_CONFIG_COUNT;
}

/** File contents keyed by repo-relative path; `null` deletes the file. */
type FileMap = Record<string, string | Buffer | null>;

interface TestWorkTree {
  /** Absolute, symlink-free path of the work tree. */
  dir: string;
  git(...args: string[]): Promise<string>;
  writeFiles(files: FileMap): Promise<void>;
  /** Stages everything and commits; returns the new HEAD sha. */
  commit(message: string, files?: FileMap): Promise<string>;
  headSha(): Promise<string>;
}

export interface TestRepo extends TestWorkTree {
  addWorktree(name: string, options?: { detach?: boolean }): Promise<TestWorkTree>;
  /** Removes the repository and every worktree created through it. */
  cleanup(): Promise<void>;
}

function createWorkTree(dir: string): TestWorkTree {
  const git = (...args: string[]) => runGit(args, { cwd: dir });

  const writeFiles = async (files: FileMap) => {
    for (const [relativePath, content] of Object.entries(files)) {
      const target = join(dir, relativePath);
      if (content === null) {
        await fs.rm(target, { force: true });
      } else {
        await fs.mkdir(dirname(target), { recursive: true });
        await fs.writeFile(target, content);
      }
    }
  };

  return {
    dir,
    git,
    writeFiles,
    async commit(message, files) {
      if (files) await writeFiles(files);
      await git('add', '-A');
      await git('commit', '-q', '--allow-empty', '--no-verify', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    headSha: () => git('rev-parse', 'HEAD'),
  };
}

export async function createTestRepo(
  options: { commits?: number; unborn?: boolean } = {},
): Promise<TestRepo> {
  isolateGitConfig();
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-test-repo-')));
  const dir = join(root, 'repo');
  await fs.mkdir(dir);

  const tree = createWorkTree(dir);
  await tree.git('init', '-q', '-b', 'main');
  await tree.git('config', 'user.name', 'Test User');
  await tree.git('config', 'user.email', 'test@example.com');
  await tree.git('config', 'commit.gpgSign', 'false');

  const commits = options.unborn ? 0 : (options.commits ?? 1);
  for (let i = 1; i <= commits; i++) {
    await tree.commit(`commit ${i}`, { [`file${i}.txt`]: `content ${i}\n` });
  }

  return {
    ...tree,
    async addWorktree(name, worktreeOptions = {}) {
      const worktreeDir = join(root, name);
      const branchArgs = worktreeOptions.detach ? ['--detach'] : ['-b', name];
      await tree.git('worktree', 'add', '-q', ...branchArgs, worktreeDir);
      return createWorkTree(worktreeDir);
    },
    cleanup: () => fs.rm(root, { recursive: true, force: true }),
  };
}
