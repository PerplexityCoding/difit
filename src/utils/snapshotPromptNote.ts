/**
 * difit fork (local history): the note added to comment prompts when the
 * target is a snapshot, since line numbers then refer to the snapshot, not
 * to the files on disk. Shared by the server and the client.
 */
export function formatSnapshotPromptNote(
  base: { seq: number } | null | undefined,
  target: { seq: number } | null | undefined,
): string | undefined {
  if (!target) return undefined;
  const range = base ? `#${base.seq} → #${target.seq}` : `#${target.seq}`;
  return `difit snapshot ${range}; line numbers refer to snapshot #${target.seq}, not the current files`;
}
