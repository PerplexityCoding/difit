/**
 * Pure mapping between timeline clicks, the `DiffSelection` sent to
 * `App.handleRevisionChange`, and the highlight shown in the rail.
 *
 * `points` is always ordered oldest → newest (as `GET /api/timeline` returns
 * it), so a lower index is an older point and the live point, when present,
 * is last.
 */
import type { DiffSelection } from '../../../types/diff.js';
import { EMPTY_TREE_SHA, type TimelinePoint } from '../../../types/localHistory.js';

export type TimelineSelectionState =
  | { kind: 'none' }
  | { kind: 'single'; pointId: string }
  /** `anchorId` is the last plainly clicked point; Ctrl/Cmd+click replaces `otherId`. */
  | { kind: 'range'; anchorId: string; otherId: string };

const NONE: TimelineSelectionState = { kind: 'none' };
/** Shortest displayed sha accepted for a prefix match (the diff pipeline returns 7). */
const MIN_SHA_PREFIX = 7;
const LIVE_TARGET = '.';

/** The commitish a point is diffed as: its sha, or `.` for the live working tree. */
function pointCommitish(point: TimelinePoint): string {
  return point.kind === 'live' ? LIVE_TARGET : point.id;
}

function indexOfPoint(points: TimelinePoint[], pointId: string): number {
  return points.findIndex((point) => point.id === pointId);
}

/** True when `displayed` (usually a 7-char short sha) names `fullSha`. */
function shaMatches(fullSha: string, displayed: string): boolean {
  if (displayed.length < MIN_SHA_PREFIX) return false;
  return fullSha.toLowerCase().startsWith(displayed.toLowerCase());
}

function commitishMatches(expected: string, displayed: string): boolean {
  if (expected === LIVE_TARGET || displayed === LIVE_TARGET) return expected === displayed;
  return shaMatches(expected, displayed);
}

/**
 * The base a point is shown against when it is selected alone: the previous
 * (older) point, or for the oldest point its first parent, the HEAD a snapshot
 * was taken on, or the empty tree when there is neither.
 */
export function previousSelectionBase(points: TimelinePoint[], index: number): string {
  const previous = points[index - 1];
  if (previous) return pointCommitish(previous);
  const point = points[index];
  if (point?.kind === 'commit') return point.parentSha ?? EMPTY_TREE_SHA;
  if (point?.kind === 'snapshot') return point.snapshot.baseHeadSha ?? EMPTY_TREE_SHA;
  return EMPTY_TREE_SHA;
}

/** The diff a selection state stands for, or `null` when it names no (known) point. */
export function selectionForState(
  points: TimelinePoint[],
  state: TimelineSelectionState,
): DiffSelection | null {
  if (state.kind === 'none') return null;
  if (state.kind === 'single') {
    const index = indexOfPoint(points, state.pointId);
    const point = points[index];
    if (!point) return null;
    return {
      baseCommitish: previousSelectionBase(points, index),
      targetCommitish: pointCommitish(point),
    };
  }

  const anchorIndex = indexOfPoint(points, state.anchorId);
  const otherIndex = indexOfPoint(points, state.otherId);
  if (anchorIndex < 0 || otherIndex < 0) return null;
  if (anchorIndex === otherIndex) {
    return selectionForState(points, { kind: 'single', pointId: state.anchorId });
  }
  const older = points[Math.min(anchorIndex, otherIndex)];
  const newer = points[Math.max(anchorIndex, otherIndex)];
  if (!older || !newer) return null;
  return { baseCommitish: pointCommitish(older), targetCommitish: pointCommitish(newer) };
}

/**
 * The next state after a click. A plain click selects the point alone; a
 * Ctrl/Cmd+click builds or edits a two-point range around the anchor, and
 * Ctrl/Cmd+clicking the anchor goes back to a single selection. Returns the
 * same object when nothing changes.
 */
export function applyClick(
  state: TimelineSelectionState,
  pointId: string,
  modifier: boolean,
  points: TimelinePoint[],
): TimelineSelectionState {
  if (indexOfPoint(points, pointId) < 0) return state;

  if (!modifier || state.kind === 'none') {
    if (state.kind === 'single' && state.pointId === pointId) return state;
    return { kind: 'single', pointId };
  }
  if (state.kind === 'single') {
    if (state.pointId === pointId) return state;
    return { kind: 'range', anchorId: state.pointId, otherId: pointId };
  }
  if (pointId === state.anchorId) return { kind: 'single', pointId };
  if (pointId === state.otherId) return state;
  return { kind: 'range', anchorId: state.anchorId, otherId: pointId };
}

/**
 * Moves a single selection one point older (`-1`, the `<` key) or newer
 * (`+1`, `>`). A range steps from its anchor; no selection starts at the
 * newest point. Stays put (same object) at either end.
 */
export function stepSelection(
  state: TimelineSelectionState,
  delta: -1 | 1,
  points: TimelinePoint[],
): TimelineSelectionState {
  const newest = points.at(-1);
  if (!newest) return state;

  const fromId =
    state.kind === 'single' ? state.pointId : state.kind === 'range' ? state.anchorId : null;
  const fromIndex = fromId === null ? -1 : indexOfPoint(points, fromId);
  const from = points[fromIndex];
  if (!from) return { kind: 'single', pointId: newest.id };

  const next = points[fromIndex + delta];
  if (!next) return state.kind === 'single' ? state : { kind: 'single', pointId: from.id };
  return { kind: 'single', pointId: next.id };
}

function findPointIndex(points: TimelinePoint[], commitish: string): number {
  if (commitish === LIVE_TARGET) return points.findIndex((point) => point.kind === 'live');
  return points.findIndex((point) => point.kind !== 'live' && shaMatches(point.id, commitish));
}

function sameDiff(selection: DiffSelection, base: string, target: string): boolean {
  return (
    commitishMatches(selection.baseCommitish, base) &&
    commitishMatches(selection.targetCommitish, target)
  );
}

/**
 * The highlight for the diff actually displayed (`diffData.baseCommitish` /
 * `targetCommitish`: short shas, or `.` for the working tree). A point shown
 * against its previous point is a single selection; two points shown
 * older → newer are a range anchored on the newer one; anything else (e.g. a
 * diff picked in the revision selector) is no selection.
 *
 * Pass the rail's `current` state to keep it, and with it a range's anchor,
 * whenever it still describes the displayed diff.
 */
export function stateFromDisplayedDiff(
  points: TimelinePoint[],
  base: string,
  target: string,
  current?: TimelineSelectionState,
): TimelineSelectionState {
  if (current) {
    const currentSelection = selectionForState(points, current);
    if (currentSelection && sameDiff(currentSelection, base, target)) return current;
  }

  const targetIndex = findPointIndex(points, target);
  const targetPoint = points[targetIndex];
  if (!targetPoint) return NONE;

  if (commitishMatches(previousSelectionBase(points, targetIndex), base)) {
    return { kind: 'single', pointId: targetPoint.id };
  }
  const baseIndex = findPointIndex(points, base);
  const basePoint = points[baseIndex];
  if (basePoint && baseIndex < targetIndex) {
    return { kind: 'range', anchorId: targetPoint.id, otherId: basePoint.id };
  }
  return NONE;
}

// ---------------------------------------------------------------------------
// Several lists: the main timeline plus each expanded stale group's snapshots.
// A point is diffed against the previous point of its own list; a range across
// two lists orders its endpoints by time.

/** Commit or snapshot time in ms; the live point is always the newest. */
function pointTime(point: TimelinePoint): number {
  if (point.kind === 'live') return Number.POSITIVE_INFINITY;
  return Date.parse(point.kind === 'commit' ? point.committedAt : point.snapshot.createdAt);
}

function listContaining(lists: TimelinePoint[][], pointId: string): TimelinePoint[] | undefined {
  return lists.find((list) => indexOfPoint(list, pointId) >= 0);
}

function findPoint(lists: TimelinePoint[][], pointId: string): TimelinePoint | undefined {
  return listContaining(lists, pointId)?.find((point) => point.id === pointId);
}

/** `selectionForState` over several lists. */
export function selectionForLists(
  lists: TimelinePoint[][],
  state: TimelineSelectionState,
): DiffSelection | null {
  if (state.kind === 'none') return null;
  if (state.kind === 'single') {
    const list = listContaining(lists, state.pointId);
    return list ? selectionForState(list, state) : null;
  }
  const anchorList = listContaining(lists, state.anchorId);
  if (anchorList && anchorList === listContaining(lists, state.otherId)) {
    return selectionForState(anchorList, state);
  }
  const anchor = findPoint(lists, state.anchorId);
  const other = findPoint(lists, state.otherId);
  if (!anchor || !other) return null;
  const [older, newer] = pointTime(anchor) <= pointTime(other) ? [anchor, other] : [other, anchor];
  if (older.kind === 'live') return null;
  return { baseCommitish: pointCommitish(older), targetCommitish: pointCommitish(newer) };
}

/** `stepSelection` within the list of the selected point (the main list when there is none). */
export function stepSelectionInLists(
  lists: TimelinePoint[][],
  state: TimelineSelectionState,
  delta: -1 | 1,
): TimelineSelectionState {
  const fromId =
    state.kind === 'single' ? state.pointId : state.kind === 'range' ? state.anchorId : null;
  const list = (fromId === null ? undefined : listContaining(lists, fromId)) ?? lists[0] ?? [];
  return stepSelection(state, delta, list);
}

/** `stateFromDisplayedDiff` over several lists, including ranges across two of them. */
export function stateFromDisplayedDiffInLists(
  lists: TimelinePoint[][],
  base: string,
  target: string,
  current?: TimelineSelectionState,
): TimelineSelectionState {
  if (current) {
    const currentSelection = selectionForLists(lists, current);
    if (currentSelection && sameDiff(currentSelection, base, target)) return current;
  }
  for (const list of lists) {
    const state = stateFromDisplayedDiff(list, base, target);
    if (state.kind !== 'none') return state;
  }

  const targetPoint = lists.map((list) => list[findPointIndex(list, target)]).find(Boolean);
  const basePoint = lists.map((list) => list[findPointIndex(list, base)]).find(Boolean);
  if (targetPoint && basePoint && pointTime(basePoint) < pointTime(targetPoint)) {
    return { kind: 'range', anchorId: targetPoint.id, otherId: basePoint.id };
  }
  return NONE;
}
