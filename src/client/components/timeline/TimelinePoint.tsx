import type { KeyboardEvent, MouseEvent, Ref } from 'react';

import type { TimelinePoint as TimelinePointData } from '../../../types/localHistory.js';
import { Tooltip } from '../Tooltip';

import {
  formatRelativeTime,
  pointAriaLabel,
  pointLabel,
  pointShortName,
  pointTimestamp,
  triggerName,
} from './timelineFormat';

/** How a row takes part in the current selection. */
export type PointHighlight =
  /** The single selection, or a range endpoint. */
  | 'selected'
  /** Strictly inside a range. */
  | 'in-range'
  /** The point a single selection is diffed against. */
  | 'from'
  | 'none';

interface TimelinePointProps {
  point: TimelinePointData;
  /** Name of what a plain click diffs this point against (`#4`, `a1b2c3d`, `empty tree`). */
  previousName: string;
  highlight: PointHighlight;
  /** Roving tabindex: only one row of the list is tabbable. */
  tabbable: boolean;
  /** The 32 px strip: glyph only. */
  collapsed?: boolean;
  /** Arrived with the last refetch. */
  isNew?: boolean;
  now: number;
  onSelect: (pointId: string, modifier: boolean) => void;
  onKeyDown?: (event: KeyboardEvent<HTMLButtonElement>, pointId: string) => void;
  onFocus?: (pointId: string) => void;
  buttonRef?: Ref<HTMLButtonElement>;
}

function Glyph({ point, selected }: { point: TimelinePointData; selected: boolean }) {
  const ring = selected
    ? 'ring-2 ring-github-accent ring-offset-1 ring-offset-github-bg-secondary'
    : '';
  let shape: string;
  if (point.kind === 'commit') {
    shape = point.isMergeBase
      ? 'w-2.5 h-2.5 rotate-45 bg-github-text-secondary'
      : point.isHead
        ? 'w-3 h-3 rounded-full bg-github-text-primary border-2 border-github-bg-secondary outline outline-1 outline-github-text-primary'
        : 'w-2.5 h-2.5 rounded-full bg-github-text-secondary';
  } else if (point.kind === 'snapshot') {
    const border = point.snapshot.trigger === 'prompt' ? 'border-dashed' : 'border-solid';
    shape = `w-3 h-3 rounded-full border-2 ${border} border-github-text-primary bg-github-bg-secondary`;
  } else {
    shape = 'w-3 h-3 rotate-45 border-2 border-github-accent bg-github-bg-secondary';
  }
  return (
    <span
      aria-hidden="true"
      data-glyph={point.kind}
      className={`relative z-10 inline-block shrink-0 ${shape} ${ring}`}
    />
  );
}

function TooltipBody({ point, previousName }: { point: TimelinePointData; previousName: string }) {
  const time = pointTimestamp(point);
  const meta = [
    point.kind === 'commit' ? point.shortSha : null,
    point.kind === 'snapshot' ? point.snapshot.shortSha : null,
    point.kind === 'snapshot' ? triggerName(point.snapshot.trigger) : null,
    time ? new Date(time).toLocaleString() : null,
  ].filter(Boolean);
  const name = pointShortName(point);

  return (
    <div className="space-y-1">
      <div className="font-mono text-github-text-secondary">
        {point.kind === 'snapshot' ? `#${point.snapshot.seq} · ` : ''}
        {meta.join(' · ') || 'working tree, including untracked files'}
      </div>
      <div className="text-github-text-primary break-words">
        {point.kind === 'commit' ? point.subject : pointLabel(point)}
      </div>
      {point.kind === 'snapshot' && point.snapshot.skippedFiles > 0 && (
        <div className="text-github-warning">
          {point.snapshot.skippedFiles} large untracked file(s) left out
        </div>
      )}
      {point.kind === 'live' && point.warning && (
        <div className="text-github-warning">⚠ {point.warning}</div>
      )}
      <div className="text-github-text-muted">
        click: {previousName} → {name} · ctrl/⌘-click: range
      </div>
    </div>
  );
}

export function TimelinePoint({
  point,
  previousName,
  highlight,
  tabbable,
  collapsed = false,
  isNew = false,
  now,
  onSelect,
  onKeyDown,
  onFocus,
  buttonRef,
}: TimelinePointProps) {
  const selected = highlight === 'selected';
  const time = pointTimestamp(point);
  const dimmed = point.kind === 'live' && point.sameAsPrevious;

  const background =
    highlight === 'in-range' || (selected && !collapsed)
      ? 'bg-github-accent/15'
      : 'hover:bg-github-bg-tertiary';
  const fromOutline =
    highlight === 'from' ? 'outline outline-1 -outline-offset-1 outline-github-border' : '';

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onSelect(point.id, event.ctrlKey || event.metaKey);
  };

  return (
    <li role="presentation" className="relative">
      <Tooltip content={<TooltipBody point={point} previousName={previousName} />} placement="left">
        <button
          ref={buttonRef}
          type="button"
          role="option"
          aria-selected={selected}
          aria-label={pointAriaLabel(point)}
          data-point-id={point.id}
          data-highlight={highlight}
          tabIndex={tabbable ? 0 : -1}
          onClick={handleClick}
          onKeyDown={(event) => onKeyDown?.(event, point.id)}
          onFocus={() => onFocus?.(point.id)}
          className={`relative flex h-8 w-full items-center gap-2 rounded text-left text-[13px] focus:outline-none focus-visible:ring-1 focus-visible:ring-github-accent ${
            collapsed ? 'justify-center px-0' : 'pl-2.5 pr-2'
          } ${background} ${fromOutline} ${dimmed ? 'opacity-50' : ''}`}
        >
          <span className="relative flex w-3 shrink-0 items-center justify-center">
            {isNew && (
              <span
                aria-hidden="true"
                data-testid="timeline-point-pulse"
                className="absolute inline-flex h-4 w-4 animate-ping rounded-full bg-github-accent/40 [animation-iteration-count:2]"
              />
            )}
            <Glyph point={point} selected={selected} />
          </span>
          {!collapsed && (
            <>
              {point.kind === 'commit' && (
                <span className="shrink-0 font-mono text-github-text-muted">
                  {point.isHead ? 'HEAD ' : ''}
                  {point.shortSha.slice(0, 3)}
                </span>
              )}
              <span
                className={`min-w-0 flex-1 truncate ${
                  selected ? 'font-semibold text-github-text-primary' : 'text-github-text-secondary'
                }`}
              >
                {pointLabel(point)}
                {point.kind === 'commit' && point.isMergeBase && (
                  <span className="text-github-text-muted"> (merge-base)</span>
                )}
              </span>
              {point.kind === 'live' && point.warning && (
                <span className="shrink-0 text-github-warning" aria-hidden="true">
                  ⚠
                </span>
              )}
              <span className="shrink-0 tabular-nums text-github-text-muted">
                {time ? formatRelativeTime(time, now) : 'now'}
              </span>
            </>
          )}
        </button>
      </Tooltip>
    </li>
  );
}
