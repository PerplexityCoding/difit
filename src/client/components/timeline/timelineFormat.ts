/** Display strings for timeline points (rows, tooltips, ARIA labels). */
import type { SnapshotTrigger, TimelinePoint } from '../../../types/localHistory.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Compact age: `now`, `9m`, `2h`, `3d`, `5mo`, `2y`. */
export function formatRelativeTime(iso: string, now: number): string {
  const elapsed = Math.max(0, now - Date.parse(iso));
  if (Number.isNaN(elapsed) || elapsed < MINUTE) return 'now';
  if (elapsed < HOUR) return `${Math.floor(elapsed / MINUTE)}m`;
  if (elapsed < DAY) return `${Math.floor(elapsed / HOUR)}h`;
  if (elapsed < 30 * DAY) return `${Math.floor(elapsed / DAY)}d`;
  if (elapsed < 365 * DAY) return `${Math.floor(elapsed / (30 * DAY))}mo`;
  return `${Math.floor(elapsed / (365 * DAY))}y`;
}

/** Time left before `iso`: `6d`, `3h`, `20m`, or `soon`. */
export function formatTimeLeft(iso: string, now: number): string {
  const left = Date.parse(iso) - now;
  if (Number.isNaN(left) || left < MINUTE) return 'soon';
  if (left < HOUR) return `${Math.floor(left / MINUTE)}m`;
  if (left < DAY) return `${Math.floor(left / HOUR)}h`;
  return `${Math.floor(left / DAY)}d`;
}

export function pointTimestamp(point: TimelinePoint): string | null {
  if (point.kind === 'commit') return point.committedAt;
  if (point.kind === 'snapshot') return point.snapshot.createdAt;
  return null;
}

/** Short name used in click hints: `a1b2c3d`, `#5`, `live`. */
export function pointShortName(point: TimelinePoint): string {
  if (point.kind === 'commit') return point.shortSha;
  if (point.kind === 'snapshot') return `#${point.snapshot.seq}`;
  return 'live';
}

/** The row text after the glyph. */
export function pointLabel(point: TimelinePoint): string {
  if (point.kind === 'commit') return point.subject;
  if (point.kind === 'snapshot') {
    return `#${point.snapshot.seq} ${point.snapshot.label ?? '(your edits)'}`;
  }
  return point.sameAsPrevious ? 'live (no changes)' : 'live';
}

const TRIGGER_NAMES: Record<SnapshotTrigger, string> = {
  stop: 'end of a Claude turn',
  prompt: 'your edits before a prompt',
  cli: 'difit snapshot',
  ui: 'snapshot button',
  reply: "Claude's fix for a review comment",
};

export function triggerName(trigger: SnapshotTrigger): string {
  return TRIGGER_NAMES[trigger];
}

/** Full description for screen readers. */
export function pointAriaLabel(point: TimelinePoint): string {
  if (point.kind === 'commit') {
    const marks = [point.isHead ? 'HEAD' : null, point.isMergeBase ? 'merge-base' : null]
      .filter(Boolean)
      .join(', ');
    return `Commit ${point.shortSha}${marks ? ` (${marks})` : ''}: ${point.subject}`;
  }
  if (point.kind === 'snapshot') {
    return `Snapshot ${pointLabel(point)}, ${triggerName(point.snapshot.trigger)}`;
  }
  const state = point.sameAsPrevious ? ', no changes since the previous point' : '';
  return `Live working tree${state}${point.warning ? ` (warning: ${point.warning})` : ''}`;
}
