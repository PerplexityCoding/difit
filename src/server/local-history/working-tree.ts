import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import type { SnapshotConfig } from './config.js';
import { GitError, runGit } from './git-exec.js';
import type { RepoContext } from './repo-context.js';

export interface WorkingTreeResult {
  treeSha: string;
  /** Untracked files left out because they exceed `maxFileSize` (repo-relative). */
  skippedFiles: string[];
}

export interface UntrackedDirectoryCount {
  /** Top-level directory with a trailing slash, or `./` for files at the root. */
  path: string;
  count: number;
}

export class TooManyUntrackedError extends Error {
  readonly count: number;
  readonly limit: number;
  /** Largest top-level directories first. */
  readonly topDirectories: UntrackedDirectoryCount[];

  constructor(count: number, limit: number, topDirectories: UntrackedDirectoryCount[]) {
    const biggest = topDirectories.map((d) => `${d.path} (${d.count})`).join(', ');
    super(
      `${count} untracked files exceed difit.snapshot.maxUntrackedFiles (${limit})` +
        (biggest ? `; biggest: ${biggest}` : ''),
    );
    this.name = 'TooManyUntrackedError';
    this.count = count;
    this.limit = limit;
    this.topDirectories = topDirectories;
  }
}

type WorkingTreeConfig = Pick<SnapshotConfig, 'maxUntrackedFiles' | 'maxFileSize' | 'exclude'>;

const TOP_DIRECTORY_LIMIT = 5;
const LSTAT_BATCH = 64;

/** Turns a user pathspec into an exclude pathspec, merging with existing long-form magic. */
function toExcludePathspec(pathspec: string): string {
  return pathspec.startsWith(':(') ? `:(exclude,${pathspec.slice(2)}` : `:(exclude)${pathspec}`;
}

export function countTopDirectories(paths: string[]): UntrackedDirectoryCount[] {
  const counts = new Map<string, number>();
  for (const path of paths) {
    const slash = path.indexOf('/');
    const key = slash === -1 ? './' : path.slice(0, slash + 1);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([path, count]) => ({ path, count }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, TOP_DIRECTORY_LIMIT);
}

async function partitionBySize(
  toplevel: string,
  paths: string[],
  maxFileSize: number,
): Promise<{ include: string[]; skipped: string[] }> {
  const include: string[] = [];
  const skipped: string[] = [];
  for (let i = 0; i < paths.length; i += LSTAT_BATCH) {
    const batch = paths.slice(i, i + LSTAT_BATCH);
    const sizes = await Promise.all(
      batch.map((path) =>
        fs.lstat(join(toplevel, path)).then(
          (stat) => stat.size,
          () => null, // vanished since ls-files: leave it out
        ),
      ),
    );
    batch.forEach((path, j) => {
      const size = sizes[j];
      if (size === null || size === undefined) return;
      (size > maxFileSize ? skipped : include).push(path);
    });
  }
  return { include, skipped };
}

async function buildOnce(
  ctx: Pick<RepoContext, 'toplevel'>,
  config: WorkingTreeConfig,
): Promise<WorkingTreeResult> {
  const cwd = ctx.toplevel;
  const tempDir = await fs.mkdtemp(join(tmpdir(), 'difit-'));
  try {
    const indexFile = join(tempDir, 'index');
    // Start from a copy of the real index so git reuses its stat cache, and so
    // staged and intent-to-add entries carry over.
    const realIndex = resolve(cwd, await runGit(['rev-parse', '--git-path', 'index'], { cwd }));
    try {
      await fs.copyFile(realIndex, indexFile);
      // Keep the original timestamps: git treats entries whose mtime is not older
      // than the index file as "racily clean" and compares their contents. A fresh
      // mtime on the copy would hide same-size edits made in the same second.
      const { atime, mtime } = await fs.stat(realIndex);
      await fs.utimes(indexFile, atime, mtime);
    } catch (error) {
      // An unborn repository may have no index yet.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    const env = { GIT_INDEX_FILE: indexFile };
    // A split index would make git write sharedindex.* files into .git/.
    const noSplit = ['-c', 'core.splitIndex=false'];

    await runGit([...noSplit, 'add', '-u'], { cwd, env });

    const excludes = config.exclude.map(toExcludePathspec);
    const listing = await runGit(
      [
        'ls-files',
        '-z',
        '--others',
        '--exclude-standard',
        ...(excludes.length > 0 ? ['--', '.', ...excludes] : []),
      ],
      { cwd, env, trim: false },
    );
    const untracked = listing
      .split('\0')
      // A trailing slash marks a nested repository; never record it as a gitlink.
      .filter((path) => path.length > 0 && !path.endsWith('/'));

    if (untracked.length > config.maxUntrackedFiles) {
      throw new TooManyUntrackedError(
        untracked.length,
        config.maxUntrackedFiles,
        countTopDirectories(untracked),
      );
    }

    const { include, skipped } = await partitionBySize(cwd, untracked, config.maxFileSize);
    if (include.length > 0) {
      await runGit(
        [...noSplit, 'add', '--pathspec-from-file=-', '--pathspec-file-nul'],
        // Literal pathspecs: a file named `*.ts` or `:(top)x` is just a name.
        { cwd, env: { ...env, GIT_LITERAL_PATHSPECS: '1' }, input: `${include.join('\0')}\0` },
      );
    }

    const treeSha = await runGit(['write-tree'], { cwd, env });
    return { treeSha, skippedFiles: skipped };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
}

function isVanishedPathError(error: unknown): boolean {
  return error instanceof GitError && /did not match any files/.test(error.stderr);
}

/**
 * Builds a tree object for the whole working tree (tracked files at their
 * working-tree content plus untracked, non-ignored files) using a private
 * temporary index. The real index, HEAD, refs and files are never touched.
 *
 * Throws `TooManyUntrackedError` when the untracked-file limit is exceeded.
 */
export async function buildWorkingTree(
  ctx: Pick<RepoContext, 'toplevel'>,
  config: WorkingTreeConfig,
): Promise<WorkingTreeResult> {
  try {
    return await buildOnce(ctx, config);
  } catch (error) {
    // A file vanished between `ls-files` and `add`: the next pass won't list it.
    if (isVanishedPathError(error)) return buildOnce(ctx, config);
    throw error;
  }
}
