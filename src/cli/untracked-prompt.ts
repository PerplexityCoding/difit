/**
 * difit fork (local history): `difit .` diffs against the live tree, which
 * already contains untracked files, so the untracked-files prompt and its
 * `git add -N` (which changes the real index) only remain for `working`.
 */
export function shouldHandleUntrackedFiles(targetCommitish: string): boolean {
  return targetCommitish === 'working';
}
