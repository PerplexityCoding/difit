import { useRef, useState, type KeyboardEvent } from 'react';

import {
  EMPTY_TREE_SHA,
  type TimelinePoint as TimelinePointData,
} from '../../../types/localHistory.js';

import { pointShortName } from './timelineFormat';
import { TimelinePoint, type PointHighlight } from './TimelinePoint';
import { previousSelectionBase, type TimelineSelectionState } from './timelineSelection';

interface TimelineTrackProps {
  /** Oldest → newest; rendered newest on top. */
  points: TimelinePointData[];
  selection: TimelineSelectionState;
  /** Accessible name of the listbox. */
  label: string;
  omittedCommits?: number;
  collapsed?: boolean;
  newPointIds?: ReadonlySet<string>;
  now: number;
  onSelect: (pointId: string, modifier: boolean) => void;
}

function highlights(
  points: TimelinePointData[],
  selection: TimelineSelectionState,
): Map<string, PointHighlight> {
  const result = new Map<string, PointHighlight>();
  if (selection.kind === 'single') {
    const index = points.findIndex((point) => point.id === selection.pointId);
    if (index < 0) return result;
    const previous = points[index - 1];
    if (previous) result.set(previous.id, 'from');
    result.set(selection.pointId, 'selected');
  } else if (selection.kind === 'range') {
    const ends = [selection.anchorId, selection.otherId].map((id) =>
      points.findIndex((point) => point.id === id),
    );
    const [low = -1, high = -1] = [...ends].sort((a, b) => a - b);
    // Both endpoints in this list: tint the segment between them.
    if (low >= 0) {
      for (let index = low + 1; index < high; index++) {
        const point = points[index];
        if (point) result.set(point.id, 'in-range');
      }
    }
    for (const index of ends) {
      const point = points[index];
      if (point) result.set(point.id, 'selected');
    }
  }
  return result;
}

function previousName(points: TimelinePointData[], index: number): string {
  const previous = points[index - 1];
  if (previous) return pointShortName(previous);
  const base = previousSelectionBase(points, index);
  return base === EMPTY_TREE_SHA ? 'empty tree' : base.slice(0, 7);
}

/** The vertical line of points, newest on top, as an ARIA listbox with a roving tabindex. */
export function TimelineTrack({
  points,
  selection,
  label,
  omittedCommits = 0,
  collapsed = false,
  newPointIds,
  now,
  onSelect,
}: TimelineTrackProps) {
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const highlightById = highlights(points, selection);

  const ids = points.map((point) => point.id);
  const selectedId =
    selection.kind === 'single'
      ? selection.pointId
      : selection.kind === 'range'
        ? selection.anchorId
        : null;
  const tabbableId = [focusedId, selectedId, ids.at(-1)].find(
    (id): id is string => id !== null && id !== undefined && ids.includes(id),
  );

  const focusPoint = (id: string | undefined) => {
    if (!id) return;
    setFocusedId(id);
    buttons.current.get(id)?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>, pointId: string) => {
    const index = ids.indexOf(pointId);
    switch (event.key) {
      case 'ArrowUp':
        focusPoint(ids[index + 1]);
        break;
      case 'ArrowDown':
        focusPoint(ids[index - 1]);
        break;
      case 'Home':
        focusPoint(ids.at(-1));
        break;
      case 'End':
        focusPoint(ids[0]);
        break;
      case 'Enter':
      case ' ':
        onSelect(pointId, event.ctrlKey || event.metaKey);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  const rows = points.map((point, index) => ({ point, index })).reverse();

  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className={`absolute top-3.5 bottom-3.5 w-px bg-github-border ${
          collapsed ? 'left-1/2' : 'left-4'
        }`}
      />
      <ul role="listbox" aria-label={label} aria-multiselectable="true" className="relative">
        {rows.map(({ point, index }) => (
          <TimelinePoint
            key={point.id}
            point={point}
            previousName={previousName(points, index)}
            highlight={highlightById.get(point.id) ?? 'none'}
            tabbable={point.id === tabbableId}
            collapsed={collapsed}
            isNew={newPointIds?.has(point.id) ?? false}
            now={now}
            onSelect={onSelect}
            onKeyDown={handleKeyDown}
            onFocus={setFocusedId}
            buttonRef={(node) => {
              if (node) buttons.current.set(point.id, node);
              else buttons.current.delete(point.id);
            }}
          />
        ))}
      </ul>
      {omittedCommits > 0 && !collapsed && (
        <div className="flex h-8 items-center gap-2 pl-2.5 text-[13px] text-github-text-muted">
          <span aria-hidden="true" className="w-3 text-center">
            ┄
          </span>
          +{omittedCommits} older
        </div>
      )}
    </div>
  );
}
