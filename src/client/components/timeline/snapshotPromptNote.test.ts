import { beforeEach, describe, expect, it } from 'vitest';

import { formatCommentsOutput } from '../../../utils/commentFormatting.js';

import { getSnapshotPromptNote, rememberTimelineSnapshots } from './snapshotPromptNote';
import {
  commitPoint,
  livePoint,
  sha,
  snapshotInfo,
  snapshotPoint,
  staleGroup,
  timelineResponse,
} from './timelineFixtures';

const HEAD = sha('1b');
const S1 = sha('2c');
const S2 = sha('3d');
const OLD_HEAD = sha('7f');
const STALE = sha('8a');

describe('getSnapshotPromptNote', () => {
  beforeEach(() => {
    rememberTimelineSnapshots(
      timelineResponse(
        [
          commitPoint(HEAD, null, { isHead: true }),
          snapshotPoint(S1, 1, HEAD),
          snapshotPoint(S2, 2, HEAD),
          livePoint(),
        ],
        { staleGroups: [staleGroup(OLD_HEAD, [snapshotInfo(STALE, 4, OLD_HEAD)])] },
      ),
    );
  });

  it('names a snapshot range (short shas, as the diff reports them)', () => {
    expect(getSnapshotPromptNote(S1.slice(0, 7), S2.slice(0, 7))).toBe(
      'difit snapshot #1 → #2; line numbers refer to snapshot #2, not the current files',
    );
  });

  it('names a snapshot shown against HEAD', () => {
    expect(getSnapshotPromptNote(HEAD.slice(0, 7), S1.slice(0, 7))).toBe(
      'difit snapshot #1; line numbers refer to snapshot #1, not the current files',
    );
  });

  it('knows the snapshots of stale groups', () => {
    expect(getSnapshotPromptNote(OLD_HEAD, STALE)).toContain('snapshot #4');
  });

  it.each([
    ['the live tree', S2.slice(0, 7), '.'],
    ['a commit target', sha('0').slice(0, 7), HEAD.slice(0, 7)],
    ['a missing target', S1, undefined],
    ['a too-short prefix', S1, S2.slice(0, 4)],
  ])('adds no note for %s', (_name, base, target) => {
    expect(getSnapshotPromptNote(base, target)).toBeUndefined();
  });

  it('keeps the last known snapshots when the timeline is unavailable', () => {
    rememberTimelineSnapshots(null);
    expect(getSnapshotPromptNote(HEAD, S1)).toBeDefined();
  });

  it('ends up in the copied prompt header', () => {
    const output = formatCommentsOutput(
      [{ id: 'c1', file: 'a.ts', line: 3, body: 'why?', timestamp: '2026-11-28T11:00:00.000Z' }],
      {
        requestedBaseCommitish: S1,
        requestedTargetCommitish: S2,
        note: getSnapshotPromptNote(S1, S2),
      },
    );
    expect(output).toContain(`diff ${S1}..${S2} (difit snapshot #1 → #2;`);
  });
});
