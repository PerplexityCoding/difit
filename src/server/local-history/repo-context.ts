import { promises as fs } from 'node:fs';
import { basename, resolve } from 'node:path';

import type { OperationInProgress } from '../../types/localHistory.js';

import { GitError, runGit, tryRunGit } from './git-exec.js';

export interface RepoContext {
  /** Absolute path of the work tree root; use it as `cwd` for every later git call. */
  toplevel: string;
  /** Per-worktree git dir (absolute). */
  gitDir: string;
  /** Git dir shared by all worktrees (absolute); refs live here. */
  commonDir: string;
  /** `main` for the main worktree, `wt-<name>` for `.git/worktrees/<name>` (see `linkedWorktreeId`). */
  worktreeId: string;
  /** `null` when HEAD is unborn (no commits yet). */
  headSha: string | null;
  /** Short branch name; `null` when HEAD is detached. Set even when HEAD is unborn. */
  branch: string | null;
  operationInProgress: OperationInProgress | null;
}

const MIN_GIT_VERSION = [2, 25] as const;

class GitVersionError extends Error {
  constructor(found: string) {
    super(
      `difit snapshots need git ${MIN_GIT_VERSION.join('.')} or newer (found ${found || 'unknown'})`,
    );
    this.name = 'GitVersionError';
  }
}

/** Parses `git version 2.39.3 (Apple Git-145)` / `git version 2.45.1.windows.1`. */
export function parseGitVersion(output: string): [number, number] | null {
  const match = /git version (\d+)\.(\d+)/.exec(output);
  if (!match) return null;
  return [Number(match[1]), Number(match[2])];
}

export const MAIN_WORKTREE_ID = 'main';

/**
 * Snapshot-ref id of a linked worktree, from its admin dir name under
 * `<commonDir>/worktrees/`. The `wt-` prefix keeps linked ids apart from the
 * main worktree's `main`: git happily names a linked worktree `main` (e.g.
 * `git worktree add ../main main`), and sharing refs would let each checkout
 * prune the other's snapshots as stale.
 *
 * Characters that can't appear in a ref name component are percent-encoded
 * (git < 2.30 didn't sanitise worktree names, so `my wt` stayed as is). `%`
 * and `.` are encoded too, which keeps the mapping injective and rules out
 * `..`, a trailing `.` and a `.lock` suffix.
 */
export function linkedWorktreeId(adminDirName: string): string {
  const encoded = Array.from(adminDirName)
    .map((char) => {
      if (!/[\u0000-\u0020\u007f~^:?*[\\%.@{}]/.test(char)) return char;
      return Array.from(
        new TextEncoder().encode(char),
        (byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`,
      ).join('');
    })
    .join('');
  return `wt-${encoded}`;
}

let gitVersionCheck: Promise<void> | null = null;

function assertGitVersion(cwd: string): Promise<void> {
  gitVersionCheck ??= runGit(['--version'], { cwd }).then((output) => {
    const version = parseGitVersion(output);
    const [minMajor, minMinor] = MIN_GIT_VERSION;
    if (!version || version[0] < minMajor || (version[0] === minMajor && version[1] < minMinor)) {
      throw new GitVersionError(output.replace(/^git version /, ''));
    }
  });
  // Don't cache a transient failure (e.g. a bad cwd); only cache the verdict.
  gitVersionCheck.catch((error: unknown) => {
    if (!(error instanceof GitVersionError)) gitVersionCheck = null;
  });
  return gitVersionCheck;
}

async function exists(path: string): Promise<boolean> {
  try {
    await fs.access(path);
    return true;
  } catch {
    return false;
  }
}

async function realpathOrSelf(path: string): Promise<string> {
  try {
    return await fs.realpath(path);
  } catch {
    return path;
  }
}

const OPERATION_MARKERS: ReadonlyArray<[string, OperationInProgress]> = [
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase'],
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
];

/**
 * Resolves everything the snapshot code needs to know about the repository
 * containing `cwd`. Returns `null` when `cwd` is not inside a git work tree
 * (including bare repositories and the inside of `.git`).
 */
export async function resolveRepoContext(cwd: string): Promise<RepoContext | null> {
  if (!(await exists(cwd))) return null;
  await assertGitVersion(cwd);

  const gitPathArgs = OPERATION_MARKERS.flatMap(([marker]) => ['--git-path', marker]);
  let output: string;
  try {
    output = await runGit(
      ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--git-common-dir', ...gitPathArgs],
      { cwd },
    );
  } catch (error) {
    if (error instanceof GitError) return null;
    throw error;
  }

  const lines = output.split('\n');
  const [toplevelLine, gitDirLine, commonDirLine, ...markerPaths] = lines;
  if (!toplevelLine || !gitDirLine || !commonDirLine) return null;

  // --git-common-dir and --git-path print paths relative to cwd in the main worktree.
  const toplevel = await realpathOrSelf(toplevelLine);
  const gitDir = await realpathOrSelf(resolve(cwd, gitDirLine));
  const commonDir = await realpathOrSelf(resolve(cwd, commonDirLine));
  const worktreeId = gitDir === commonDir ? MAIN_WORKTREE_ID : linkedWorktreeId(basename(gitDir));

  const [headSha, branch, operationInProgress] = await Promise.all([
    tryRunGit(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: toplevel }),
    tryRunGit(['symbolic-ref', '-q', '--short', 'HEAD'], { cwd: toplevel }),
    detectOperation(cwd, markerPaths),
  ]);

  return {
    toplevel,
    gitDir,
    commonDir,
    worktreeId,
    headSha: headSha || null,
    branch: branch || null,
    operationInProgress,
  };
}

async function detectOperation(
  cwd: string,
  markerPaths: string[],
): Promise<OperationInProgress | null> {
  const present = await Promise.all(
    OPERATION_MARKERS.map((_, i) => {
      const markerPath = markerPaths[i];
      return markerPath ? exists(resolve(cwd, markerPath)) : Promise.resolve(false);
    }),
  );
  const index = present.indexOf(true);
  return index === -1 ? null : (OPERATION_MARKERS[index]?.[1] ?? null);
}
