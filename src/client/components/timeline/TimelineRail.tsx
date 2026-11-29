import { Camera, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

import type { DiffSelection } from '../../../types/diff.js';
import type {
  SnapshotResult,
  TimelinePoint,
  TimelineResponse,
} from '../../../types/localHistory.js';

import { StaleGroupSection, staleGroupPoints } from './StaleGroupSection';
import {
  applyClick,
  selectionForLists,
  stateFromDisplayedDiffInLists,
  stepSelectionInLists,
  type TimelineSelectionState,
} from './timelineSelection';
import { TimelineTrack } from './TimelineTrack';
import { useTimeline } from './useTimeline';
import { useTimelineHotkeys } from './useTimelineHotkeys';

const COLLAPSED_STORAGE_KEY = 'difit.timelineRailCollapsed';
const WIDTH_STORAGE_KEY = 'difit.timelineRailWidth';
const DEFAULT_WIDTH = 300;
const MIN_WIDTH = 220;
const MAX_WIDTH = 640;
const COLLAPSED_WIDTH = 32;
const PULSE_MS = 2000;
const TOAST_MS = 4000;
const CLOCK_MS = 30_000;
/** Within this distance of the top, new points scroll the rail back to the top. */
const NEAR_TOP_PX = 48;

export interface TimelineRailProps {
  /** `diffData.baseCommitish` (short sha). */
  resolvedBase?: string;
  /** `diffData.targetCommitish` (short sha, or `.` for the working tree). */
  resolvedTarget?: string;
  /** `App.handleRevisionChange`. */
  onSelectDiff: (selection: DiffSelection) => void;
}

function readCollapsed(): boolean {
  try {
    return window.localStorage.getItem(COLLAPSED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    window.localStorage.setItem(COLLAPSED_STORAGE_KEY, String(collapsed));
  } catch {
    // Per-browser convenience only.
  }
}

const clampWidth = (width: number): number => Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width));

function readWidth(): number {
  try {
    const parsed = Number.parseInt(window.localStorage.getItem(WIDTH_STORAGE_KEY) ?? '', 10);
    return Number.isFinite(parsed) ? clampWidth(parsed) : DEFAULT_WIDTH;
  } catch {
    return DEFAULT_WIDTH;
  }
}

function writeWidth(width: number): void {
  try {
    window.localStorage.setItem(WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Per-browser convenience only.
  }
}

const NO_SELECTION: TimelineSelectionState = { kind: 'none' };

function latestSnapshotSeq(timeline: TimelineResponse): number | null {
  const seqs = timeline.points.flatMap((point) =>
    point.kind === 'snapshot' ? [point.snapshot.seq] : [],
  );
  return seqs.at(-1) ?? null;
}

/** The inline toast text for the 📸 button. */
export function describeSnapshotResult(
  result: SnapshotResult | null,
  latestSeq: number | null,
): string {
  if (!result) return 'Snapshot failed';
  if (result.status === 'created') {
    const skipped = result.snapshot.skippedFiles;
    return `Snapshot #${result.snapshot.seq} created${
      skipped > 0 ? ` (${skipped} large file${skipped === 1 ? '' : 's'} left out)` : ''
    }`;
  }
  switch (result.reason) {
    case 'unchanged':
      return latestSeq === null
        ? 'No changes since the last snapshot'
        : `No changes since #${latestSeq}`;
    case 'clean':
      return 'No changes since HEAD';
    case 'operation-in-progress':
      return `Snapshots are paused${result.detail ? ` (${result.detail})` : ''}`;
    case 'too-many-untracked':
      return `Too many untracked files${result.detail ? `: ${result.detail}` : ''}`;
    case 'conflict':
      return 'Another snapshot was being written, try again';
    case 'disabled':
    case 'not-a-repo':
      return 'Snapshots are not available here';
  }
}

function headDescription(timeline: TimelineResponse): string {
  const { head } = timeline;
  if (head.unborn) return 'no commits yet';
  if (head.detached) return `detached @ ${head.sha?.slice(0, 7) ?? ''}`;
  return head.branch ?? '';
}

/** Ids present now that were not in the previous timeline (none on the first load). */
function useNewPointIds(points: TimelinePoint[] | undefined): ReadonlySet<string> {
  const previous = useRef<Set<string> | null>(null);
  const [newIds, setNewIds] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    if (!points) return;
    const ids = new Set(points.map((point) => point.id));
    const before = previous.current;
    previous.current = ids;
    if (!before) return;
    const added = [...ids].filter((id) => !before.has(id) && id !== 'live');
    if (added.length === 0) return;
    setNewIds(new Set(added));
    const timer = setTimeout(() => setNewIds(new Set()), PULSE_MS);
    return () => clearTimeout(timer);
  }, [points]);

  return newIds;
}

export function TimelineRail({ resolvedBase, resolvedTarget, onSelectDiff }: TimelineRailProps) {
  const { timeline, takeSnapshot, deleteStaleGroup } = useTimeline();
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [width, setWidth] = useState(readWidth);
  const [clickState, setClickState] = useState<TimelineSelectionState>(NO_SELECTION);
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const [isSnapshotting, setIsSnapshotting] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const scrollRef = useRef<HTMLDivElement>(null);

  const points = timeline?.points;
  const staleLists = useMemo(
    () => (timeline?.staleGroups ?? []).map((group) => staleGroupPoints(group)),
    [timeline],
  );
  const lists = useMemo(() => [points ?? [], ...staleLists], [points, staleLists]);
  const newPointIds = useNewPointIds(points);

  // The highlight follows the diff actually displayed (no auto-follow on refetches).
  const highlight = useMemo(
    () =>
      resolvedBase && resolvedTarget
        ? stateFromDisplayedDiffInLists(lists, resolvedBase, resolvedTarget, clickState)
        : NO_SELECTION,
    [lists, resolvedBase, resolvedTarget, clickState],
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), TOAST_MS);
    return () => clearTimeout(timer);
  }, [toast]);

  // New points arrive on top: bring them into view unless the user scrolled away.
  useEffect(() => {
    const container = scrollRef.current;
    if (container && newPointIds.size > 0 && container.scrollTop <= NEAR_TOP_PX) {
      container.scrollTop = 0;
    }
  }, [newPointIds]);

  const applyState = useCallback(
    (next: TimelineSelectionState) => {
      if (next === highlight) return;
      const selection = selectionForLists(lists, next);
      if (!selection) return;
      setClickState(next);
      onSelectDiff(selection);
    },
    [highlight, lists, onSelectDiff],
  );

  const handleSelect = useCallback(
    (pointId: string, modifier: boolean) => {
      applyState(applyClick(highlight, pointId, modifier, lists.flat()));
    },
    [applyState, highlight, lists],
  );

  const handleStep = useCallback(
    (delta: -1 | 1) => applyState(stepSelectionInLists(lists, highlight, delta)),
    [applyState, highlight, lists],
  );
  useTimelineHotkeys(handleStep, timeline !== null);

  const toggleCollapsed = () => {
    setCollapsed((value) => {
      writeCollapsed(!value);
      return !value;
    });
  };

  // The rail sits on the right, so dragging its left edge leftwards widens it.
  const handleResizeStart = (event: ReactMouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = width;
    let latest = startWidth;
    const previousCursor = document.body.style.cursor;
    document.body.style.cursor = 'col-resize';

    const handleMove = (move: MouseEvent) => {
      latest = clampWidth(startWidth + (startX - move.clientX));
      setWidth(latest);
    };
    const handleUp = () => {
      document.body.style.cursor = previousCursor;
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
      writeWidth(latest);
    };
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
  };

  const handleSnapshot = async () => {
    if (!timeline || isSnapshotting) return;
    setIsSnapshotting(true);
    const result = await takeSnapshot();
    setIsSnapshotting(false);
    setToast(describeSnapshotResult(result, latestSnapshotSeq(timeline)));
  };

  const toggleGroup = (key: string) => {
    setExpandedGroups((groups) => {
      const next = new Set(groups);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  if (!timeline || !points) return null;

  return (
    <aside
      aria-label="History"
      data-testid="timeline-rail"
      data-collapsed={collapsed}
      className="relative flex shrink-0 flex-col border-l border-github-border bg-github-bg-secondary"
      style={{ width: `${collapsed ? COLLAPSED_WIDTH : width}px` }}
    >
      {!collapsed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize the history"
          title="Drag to resize the history"
          data-testid="timeline-rail-resize"
          onMouseDown={handleResizeStart}
          className="absolute inset-y-0 -left-0.5 z-10 w-1 cursor-col-resize hover:bg-github-text-muted"
        />
      )}
      <div
        className={`flex h-9 shrink-0 items-center border-b border-github-border ${
          collapsed ? 'justify-center' : 'gap-1 pl-3 pr-1'
        }`}
      >
        {!collapsed && (
          <>
            <span className="text-[13px] font-semibold text-github-text-primary">History</span>
            <span className="min-w-0 flex-1 truncate text-[13px] text-github-text-muted">
              {headDescription(timeline)}
            </span>
            <button
              type="button"
              onClick={() => void handleSnapshot()}
              disabled={isSnapshotting}
              title="Take a snapshot of the working tree now"
              aria-label="Take a snapshot"
              className="rounded p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary disabled:opacity-50"
            >
              <Camera size={15} />
            </button>
          </>
        )}
        <button
          type="button"
          onClick={toggleCollapsed}
          title={collapsed ? 'Expand the history' : 'Collapse the history'}
          aria-label={collapsed ? 'Expand the history' : 'Collapse the history'}
          aria-expanded={!collapsed}
          className="rounded p-1.5 text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
        >
          {collapsed ? <ChevronsLeft size={15} /> : <ChevronsRight size={15} />}
        </button>
      </div>

      {!collapsed && toast && (
        <div
          role="status"
          className="shrink-0 border-b border-github-border px-3 py-1.5 text-[13px] text-github-text-secondary"
        >
          {toast}
        </div>
      )}
      {!collapsed && timeline.operationInProgress && (
        <div
          role="note"
          className="shrink-0 border-b border-github-border px-3 py-1.5 text-[13px] text-github-warning"
        >
          Snapshots paused ({timeline.operationInProgress} in progress)
        </div>
      )}

      <div ref={scrollRef} className={`flex-1 overflow-y-auto py-1 ${collapsed ? '' : 'px-1'}`}>
        <TimelineTrack
          points={points}
          selection={highlight}
          label="History: live working tree, snapshots and commits, newest first"
          omittedCommits={timeline.omittedCommits}
          collapsed={collapsed}
          newPointIds={newPointIds}
          now={now}
          onSelect={handleSelect}
        />
        {!collapsed &&
          timeline.staleGroups.map((group, index) => {
            const key = group.headSha ?? 'unborn';
            return (
              <StaleGroupSection
                key={key}
                group={group}
                points={staleLists[index] ?? []}
                selection={highlight}
                expanded={expandedGroups.has(key)}
                onToggle={() => toggleGroup(key)}
                onSelect={handleSelect}
                onDelete={deleteStaleGroup}
                now={now}
              />
            );
          })}
      </div>
    </aside>
  );
}
