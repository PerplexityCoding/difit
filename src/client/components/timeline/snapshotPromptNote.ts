/**
 * Module-level lookup (sha → snapshot) that `useTimeline` fills, so the
 * copy-prompt code in `App.tsx` can name a snapshot target without knowing
 * about the timeline.
 */
import type { SnapshotInfo, TimelineResponse } from '../../../types/localHistory.js';
import { formatSnapshotPromptNote } from '../../../utils/snapshotPromptNote.js';

const MIN_SHA_PREFIX = 7;
let knownSnapshots: SnapshotInfo[] = [];

/** Remembers the snapshots of the current group and of every stale group. */
export function rememberTimelineSnapshots(timeline: TimelineResponse | null): void {
  if (!timeline) return;
  knownSnapshots = [
    ...timeline.points.flatMap((point) => (point.kind === 'snapshot' ? [point.snapshot] : [])),
    ...timeline.staleGroups.flatMap((group) => group.snapshots),
  ];
}

function findSnapshot(commitish: string | undefined): SnapshotInfo | undefined {
  if (!commitish || commitish.length < MIN_SHA_PREFIX) return undefined;
  const prefix = commitish.toLowerCase();
  return knownSnapshots.find((snapshot) => snapshot.sha.startsWith(prefix));
}

/**
 * The prompt note for a diff whose target is a snapshot (`base`/`target` as
 * full or short shas); `undefined` for any other target, including `.`.
 */
export function getSnapshotPromptNote(
  base: string | undefined,
  target: string | undefined,
): string | undefined {
  return formatSnapshotPromptNote(findSnapshot(base), findSnapshot(target));
}
