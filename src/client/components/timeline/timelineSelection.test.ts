import { describe, expect, it } from 'vitest';

import {
  EMPTY_TREE_SHA,
  type SnapshotInfo,
  type TimelineCommitPoint,
  type TimelineLivePoint,
  type TimelinePoint,
  type TimelineSnapshotPoint,
} from '../../../types/localHistory.js';

import {
  applyClick,
  previousSelectionBase,
  selectionForLists,
  selectionForState,
  stateFromDisplayedDiff,
  stateFromDisplayedDiffInLists,
  stepSelection,
  stepSelectionInLists,
  type TimelineSelectionState,
} from './timelineSelection.js';

const sha = (seed: string): string => seed.repeat(40).slice(0, 40);
const short = (full: string): string => full.slice(0, 7);

const PARENT = sha('0');
const C1 = sha('a1');
const C2 = sha('b2');
const S1 = sha('c3');
const S2 = sha('d4');

function commit(id: string, parentSha: string | null, isHead = false): TimelineCommitPoint {
  return {
    kind: 'commit',
    id,
    sha: id,
    shortSha: short(id),
    parentSha,
    subject: `commit ${short(id)}`,
    committedAt: '2026-11-28T10:00:00.000Z',
    isHead,
    isMergeBase: false,
  };
}

function snapshot(id: string, seq: number, baseHeadSha: string | null): TimelineSnapshotPoint {
  const info: SnapshotInfo = {
    ref: `refs/difit/wip/main/${baseHeadSha ?? 'unborn'}/${String(seq).padStart(4, '0')}`,
    sha: id,
    shortSha: short(id),
    treeSha: sha('e'),
    baseHeadSha,
    worktreeId: 'main',
    seq,
    label: `turn ${seq}`,
    trigger: 'stop',
    sessionId: null,
    createdAt: '2026-11-28T11:00:00.000Z',
    skippedFiles: 0,
  };
  return { kind: 'snapshot', id, snapshot: info };
}

const LIVE: TimelineLivePoint = {
  kind: 'live',
  id: 'live',
  sameAsPrevious: false,
  untrackedIncluded: true,
  warning: null,
};

/** C1 → C2 (HEAD) → S1 → S2 → live, oldest first. */
const POINTS: TimelinePoint[] = [
  commit(C1, PARENT),
  commit(C2, C1, true),
  snapshot(S1, 1, C2),
  snapshot(S2, 2, C2),
  LIVE,
];

const none: TimelineSelectionState = { kind: 'none' };
const single = (pointId: string): TimelineSelectionState => ({ kind: 'single', pointId });
const range = (anchorId: string, otherId: string): TimelineSelectionState => ({
  kind: 'range',
  anchorId,
  otherId,
});

describe('previousSelectionBase', () => {
  it.each([
    ['the oldest commit → its first parent', POINTS, 0, PARENT],
    ['a commit → the previous commit', POINTS, 1, C1],
    ['the first snapshot → HEAD', POINTS, 2, C2],
    ['a snapshot → the previous snapshot', POINTS, 3, S1],
    ['live → the latest snapshot', POINTS, 4, S2],
    ['live without snapshots → HEAD', [commit(C1, PARENT), commit(C2, C1, true), LIVE], 2, C2],
    ['a root commit → the empty tree', [commit(C1, null, true), LIVE], 0, EMPTY_TREE_SHA],
    ['an unborn first snapshot → the empty tree', [snapshot(S1, 1, null), LIVE], 0, EMPTY_TREE_SHA],
    ['a lone stale snapshot → the HEAD it was taken on', [snapshot(S1, 1, C1)], 0, C1],
    ['unborn live without snapshots → the empty tree', [LIVE], 0, EMPTY_TREE_SHA],
  ])('%s', (_name, points, index, expected) => {
    expect(previousSelectionBase(points, index)).toBe(expected);
  });
});

describe('selectionForState', () => {
  it.each([
    ['none', none, null],
    ['an unknown point', single('missing'), null],
    ['a single commit', single(C2), { baseCommitish: C1, targetCommitish: C2 }],
    ['a single snapshot', single(S1), { baseCommitish: C2, targetCommitish: S1 }],
    ['the live point', single('live'), { baseCommitish: S2, targetCommitish: '.' }],
    ['a range, anchor newer', range(S2, C1), { baseCommitish: C1, targetCommitish: S2 }],
    ['a range, anchor older', range(C1, S2), { baseCommitish: C1, targetCommitish: S2 }],
    ['a range to live', range('live', C2), { baseCommitish: C2, targetCommitish: '.' }],
    ['a range with one endpoint gone', range(S1, 'missing'), null],
    ['a degenerate range', range(S1, S1), { baseCommitish: C2, targetCommitish: S1 }],
  ])('%s', (_name, state, expected) => {
    expect(selectionForState(POINTS, state)).toEqual(expected);
  });

  it('never uses `X^` bases, so base and target always differ', () => {
    for (const point of POINTS) {
      const selection = selectionForState(POINTS, single(point.id));
      expect(selection?.baseCommitish).not.toMatch(/\^/);
      expect(selection?.baseCommitish).not.toBe(selection?.targetCommitish);
    }
  });
});

describe('applyClick', () => {
  it.each<[string, TimelineSelectionState, string, boolean, TimelineSelectionState]>([
    ['plain click from none', none, S1, false, single(S1)],
    ['plain click moves a single', single(S1), S2, false, single(S2)],
    ['plain click ends a range', range(S2, C1), C2, false, single(C2)],
    ['modifier click from none selects alone', none, S1, true, single(S1)],
    ['modifier click builds a range on the anchor', single(S2), C1, true, range(S2, C1)],
    ['modifier click replaces the other endpoint', range(S2, C1), C2, true, range(S2, C2)],
    ['modifier click on the anchor returns to single', range(S2, C1), S2, true, single(S2)],
  ])('%s', (_name, state, pointId, modifier, expected) => {
    expect(applyClick(state, pointId, modifier, POINTS)).toEqual(expected);
  });

  it.each<[string, TimelineSelectionState, string, boolean]>([
    ['plain click on the selected point', single(S1), S1, false],
    ['modifier click on the selected point', single(S1), S1, true],
    ['modifier click on the other endpoint', range(S2, C1), C1, true],
    ['click on an unknown point', single(S1), 'missing', false],
  ])('%s keeps the same state object', (_name, state, pointId, modifier) => {
    expect(applyClick(state, pointId, modifier, POINTS)).toBe(state);
  });

  it('keeps at most two points across a run of modifier clicks', () => {
    let state: TimelineSelectionState = single(S2);
    for (const pointId of [C1, C2, S1]) state = applyClick(state, pointId, true, POINTS);
    expect(state).toEqual(range(S2, S1));
  });
});

describe('stepSelection', () => {
  it.each<[string, TimelineSelectionState, -1 | 1, TimelineSelectionState]>([
    ['< moves to the older point', single(S2), -1, single(S1)],
    ['> moves to the newer point', single(S1), 1, single(S2)],
    ['> from the newest snapshot reaches live', single(S2), 1, single('live')],
    ['a range steps from its anchor', range(S2, C1), -1, single(S1)],
    ['a range at the end collapses to its anchor', range('live', C1), 1, single('live')],
    ['none starts at the newest point (<)', none, -1, single('live')],
    ['none starts at the newest point (>)', none, 1, single('live')],
    ['an unknown point restarts at the newest', single('missing'), -1, single('live')],
  ])('%s', (_name, state, delta, expected) => {
    expect(stepSelection(state, delta, POINTS)).toEqual(expected);
  });

  it.each<[string, TimelineSelectionState, -1 | 1]>([
    ['< at the oldest point', single(C1), -1],
    ['> at the live point', single('live'), 1],
  ])('%s stays put', (_name, state, delta) => {
    expect(stepSelection(state, delta, POINTS)).toBe(state);
  });

  it('does nothing without points', () => {
    expect(stepSelection(none, 1, [])).toBe(none);
  });
});

describe('stateFromDisplayedDiff', () => {
  it.each<[string, TimelinePoint[], string, string, TimelineSelectionState]>([
    ['a single snapshot (short shas)', POINTS, short(S1), short(S2), single(S2)],
    ['a single commit', POINTS, short(C1), short(C2), single(C2)],
    ['the first snapshot against HEAD', POINTS, short(C2), short(S1), single(S1)],
    ['live against the latest snapshot', POINTS, short(S2), '.', single('live')],
    ['the oldest commit against its parent', POINTS, short(PARENT), short(C1), single(C1)],
    ['a range', POINTS, short(C1), short(S2), range(S2, C1)],
    [
      'the initial `difit .` (HEAD → live) with snapshots',
      POINTS,
      short(C2),
      '.',
      range('live', C2),
    ],
    [
      'the initial `difit .` without snapshots',
      [commit(C1, PARENT), commit(C2, C1, true), LIVE],
      short(C2),
      '.',
      single('live'),
    ],
    [
      'a root commit against the empty tree',
      [commit(C1, null, true), LIVE],
      short(EMPTY_TREE_SHA),
      short(C1),
      single(C1),
    ],
    [
      'an unborn first snapshot against the empty tree',
      [snapshot(S1, 1, null), LIVE],
      short(EMPTY_TREE_SHA),
      short(S1),
      single(S1),
    ],
    ['full shas', POINTS, S1, S2, single(S2)],
    ['a reversed range (newer → older)', POINTS, short(S2), short(C1), none],
    ['a base outside the timeline', POINTS, short(sha('f')), short(S2), none],
    ['a target outside the timeline', POINTS, short(C1), short(sha('f')), none],
    ['the staged target', POINTS, short(C2), 'staged', none],
    ['the working target', POINTS, short(C2), 'working', none],
    ['an unresolved ref name', POINTS, 'HEAD', '.', none],
    ['a too-short prefix', POINTS, S1.slice(0, 4), short(S2), none],
    ['no timeline points', [], short(C2), '.', none],
  ])('%s', (_name, points, base, target, expected) => {
    expect(stateFromDisplayedDiff(points, base, target)).toEqual(expected);
  });

  it('round-trips every single selection', () => {
    for (const point of POINTS) {
      const selection = selectionForState(POINTS, single(point.id));
      if (!selection) throw new Error(`no selection for ${point.id}`);
      const target = selection.targetCommitish === '.' ? '.' : short(selection.targetCommitish);
      expect(stateFromDisplayedDiff(POINTS, short(selection.baseCommitish), target)).toEqual(
        single(point.id),
      );
    }
  });

  it('keeps the current state, and its anchor, while it matches the displayed diff', () => {
    const current = range(C1, S2);
    expect(stateFromDisplayedDiff(POINTS, short(C1), short(S2), current)).toBe(current);
  });

  it('drops the current state when the displayed diff moved elsewhere', () => {
    expect(stateFromDisplayedDiff(POINTS, short(S1), short(S2), range(C1, S2))).toEqual(single(S2));
  });

  it('drops the current state when its points are gone after a refetch', () => {
    const refetched = [commit(C1, PARENT), commit(C2, C1, true), LIVE];
    expect(stateFromDisplayedDiff(refetched, short(S1), short(S2), single(S2))).toEqual(none);
  });
});

describe('several lists (main timeline + stale groups)', () => {
  const OLD_HEAD = sha('7f');
  const T1 = sha('e5');
  const T2 = sha('f6');
  const stale: TimelinePoint[] = [snapshot(T1, 1, OLD_HEAD), snapshot(T2, 2, OLD_HEAD)].map(
    (point) => ({
      ...point,
      snapshot: { ...point.snapshot, createdAt: '2026-11-28T09:00:00.000Z' },
    }),
  );
  const LISTS = [POINTS, stale];

  it.each([
    ['a stale snapshot → its previous one', single(T2), { baseCommitish: T1, targetCommitish: T2 }],
    [
      'the first stale snapshot → its old HEAD',
      single(T1),
      { baseCommitish: OLD_HEAD, targetCommitish: T1 },
    ],
    ['a main point is unaffected', single('live'), { baseCommitish: S2, targetCommitish: '.' }],
    [
      'a range across lists, ordered by time',
      range(S2, T1),
      { baseCommitish: T1, targetCommitish: S2 },
    ],
    [
      'a range from a stale snapshot to live',
      range(T2, 'live'),
      { baseCommitish: T2, targetCommitish: '.' },
    ],
    ['an unknown point', single('missing'), null],
  ])('selectionForLists: %s', (_name, state, expected) => {
    expect(selectionForLists(LISTS, state)).toEqual(expected);
  });

  it.each<[string, string, string, TimelineSelectionState]>([
    ['a single stale snapshot', short(T1), short(T2), single(T2)],
    ['the first stale snapshot', short(OLD_HEAD), short(T1), single(T1)],
    ['a main single', short(S1), short(S2), single(S2)],
    ['a cross-list range', short(T1), short(S2), range(S2, T1)],
    ['a reversed cross-list range', short(S2), short(T1), none],
  ])('stateFromDisplayedDiffInLists: %s', (_name, base, target, expected) => {
    expect(stateFromDisplayedDiffInLists(LISTS, base, target)).toEqual(expected);
  });

  it('keeps a cross-list current state while it matches', () => {
    const current = range(T1, S2);
    expect(stateFromDisplayedDiffInLists(LISTS, short(T1), short(S2), current)).toBe(current);
  });

  it.each<[string, TimelineSelectionState, -1 | 1, TimelineSelectionState]>([
    ['steps inside a stale group', single(T2), -1, single(T1)],
    ['stays at the end of a stale group', single(T2), 1, single(T2)],
    ['starts at the newest main point', none, -1, single('live')],
  ])('stepSelectionInLists: %s', (_name, state, delta, expected) => {
    expect(stepSelectionInLists(LISTS, state, delta)).toEqual(expected);
  });
});
