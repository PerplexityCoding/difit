import { ChevronDown, ChevronRight, Trash2 } from 'lucide-react';
import { useId, useState } from 'react';

import type { TimelinePoint, TimelineStaleGroup } from '../../../types/localHistory.js';

import { formatTimeLeft } from './timelineFormat';
import type { TimelineSelectionState } from './timelineSelection';
import { TimelineTrack } from './TimelineTrack';

/** A stale group's snapshots as timeline points, oldest → newest. */
export function staleGroupPoints(group: TimelineStaleGroup): TimelinePoint[] {
  return group.snapshots.map((snapshot) => ({ kind: 'snapshot', id: snapshot.sha, snapshot }));
}

interface StaleGroupSectionProps {
  group: TimelineStaleGroup;
  points: TimelinePoint[];
  selection: TimelineSelectionState;
  expanded: boolean;
  onToggle: () => void;
  onSelect: (pointId: string, modifier: boolean) => void;
  /** Resolves to false when the delete failed. */
  onDelete: (headSha: string | null) => Promise<boolean>;
  now: number;
}

/** A collapsed `▸ previous HEAD <sha> (<n>)` section below the history, with a delete button. */
export function StaleGroupSection({
  group,
  points,
  selection,
  expanded,
  onToggle,
  onSelect,
  onDelete,
  now,
}: StaleGroupSectionProps) {
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const bodyId = useId();
  const head = group.headShortSha ?? 'unborn';
  const count = group.snapshots.length;

  const handleDelete = async () => {
    const what = `${count} snapshot${count === 1 ? '' : 's'} taken on previous HEAD ${head}`;
    if (!confirm(`Delete ${what}?`)) return;
    setDeleting(true);
    setFailed(false);
    const ok = await onDelete(group.headSha);
    setDeleting(false);
    setFailed(!ok);
  };

  return (
    <section className="border-t border-github-border pt-1" aria-label={`Previous HEAD ${head}`}>
      <div className="flex items-center gap-1 pl-1 pr-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={bodyId}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-center gap-1 rounded py-1 text-left text-[13px] text-github-text-secondary hover:bg-github-bg-tertiary hover:text-github-text-primary"
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          <span className="truncate">
            previous HEAD <span className="font-mono">{head}</span> ({count})
          </span>
        </button>
        <button
          type="button"
          onClick={() => void handleDelete()}
          disabled={deleting}
          aria-label={`Delete the snapshots of previous HEAD ${head}`}
          title="Delete these snapshots"
          className="shrink-0 rounded p-1 text-github-text-muted hover:bg-github-bg-tertiary hover:text-github-danger disabled:opacity-50"
        >
          <Trash2 size={13} />
        </button>
      </div>
      <div className="truncate pl-6 pr-2 text-[13px] text-github-text-muted">
        {group.headSubject ? `“${group.headSubject}” · ` : ''}expires in{' '}
        {formatTimeLeft(group.expiresAt, now)}
      </div>
      {failed && (
        <div role="alert" className="pl-6 pr-2 text-[13px] text-github-danger">
          Could not delete these snapshots.
        </div>
      )}
      {expanded && (
        <div id={bodyId} className="pt-1">
          <TimelineTrack
            points={points}
            selection={selection}
            label={`Snapshots of previous HEAD ${head}`}
            now={now}
            onSelect={onSelect}
          />
        </div>
      )}
    </section>
  );
}
