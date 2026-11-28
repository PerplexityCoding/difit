/**
 * Timeline data for the history rail: `GET /api/timeline`, kept fresh through
 * its own `EventSource` on `/api/watch` (so `useFileWatch` stays untouched).
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { SnapshotResult, TimelineResponse } from '../../../types/localHistory.js';
import type { WatchEvent } from '../../../types/watch.js';
import { resolveEventSourceUrl } from '../../utils/eventSourceUrl';

import { rememberTimelineSnapshots } from './snapshotPromptNote';

interface TimelineHook {
  /** `null` while loading, and whenever the server has no timeline (404, 400, 500…): render nothing. */
  timeline: TimelineResponse | null;
  isLoading: boolean;
  refresh: () => Promise<void>;
  /** `POST /api/snapshots`; `null` when the request failed. */
  takeSnapshot: (label?: string) => Promise<SnapshotResult | null>;
  /** `DELETE /api/snapshots/groups/:head` (`null` = the unborn group); false when it failed. */
  deleteStaleGroup: (headSha: string | null) => Promise<boolean>;
}

async function fetchTimeline(): Promise<TimelineResponse | null> {
  try {
    const response = await fetch('/api/timeline');
    if (!response.ok) return null;
    const body = (await response.json()) as Partial<TimelineResponse> | null;
    // Anything else (an older server, a catch-all route) means there is no timeline.
    if (body?.version !== 1 || !Array.isArray(body.points) || !Array.isArray(body.staleGroups)) {
      return null;
    }
    return body as TimelineResponse;
  } catch {
    return null;
  }
}

function parseWatchEvent(data: unknown): WatchEvent | null {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data) as WatchEvent;
  } catch {
    return null;
  }
}

export function useTimeline(): TimelineHook {
  const [timeline, setTimeline] = useState<TimelineResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  // Set once the server has served a timeline; a later failed refetch keeps the subscription.
  const [isAvailable, setIsAvailable] = useState(false);
  const fingerprintRef = useRef<string | null>(null);
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);

  const refresh = useCallback(async () => {
    // Only the latest request may land, so a slow older response can't overwrite a newer one.
    const requestId = ++requestIdRef.current;
    const next = await fetchTimeline();
    if (!mountedRef.current || requestId !== requestIdRef.current) return;
    fingerprintRef.current = next?.fingerprint ?? null;
    rememberTimelineSnapshots(next);
    setTimeline(next);
    setIsLoading(false);
    if (next) setIsAvailable(true);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refresh();
    return () => {
      mountedRef.current = false;
    };
  }, [refresh]);

  // Subscribe only once the server has shown it serves a timeline (not on the static site or stdin diffs).
  useEffect(() => {
    if (!isAvailable || typeof EventSource === 'undefined') return;
    const eventSource = new EventSource(resolveEventSourceUrl('/api/watch'));
    let opened = false;

    eventSource.onopen = () => {
      // After a reconnect, catch up on whatever was broadcast while we were away.
      if (opened) void refresh();
      opened = true;
    };
    eventSource.onmessage = (message: MessageEvent) => {
      const event = parseWatchEvent(message.data);
      if (!event) return;
      if (event.type === 'timelineChanged') {
        if (event.fingerprint !== fingerprintRef.current) void refresh();
      } else if (event.type === 'reload') {
        // Working tree edits don't change the fingerprint, but they do change the live point.
        void refresh();
      }
    };

    return () => eventSource.close();
  }, [isAvailable, refresh]);

  const takeSnapshot = useCallback(
    async (label?: string): Promise<SnapshotResult | null> => {
      try {
        const response = await fetch('/api/snapshots', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(label === undefined ? {} : { label }),
        });
        if (!response.ok) return null;
        const result = (await response.json()) as SnapshotResult;
        if (result.status === 'created') await refresh();
        return result;
      } catch {
        return null;
      }
    },
    [refresh],
  );

  const deleteStaleGroup = useCallback(
    async (headSha: string | null): Promise<boolean> => {
      try {
        const response = await fetch(
          `/api/snapshots/groups/${encodeURIComponent(headSha ?? 'unborn')}`,
          { method: 'DELETE' },
        );
        if (!response.ok) return false;
        await refresh();
        return true;
      } catch {
        return false;
      }
    },
    [refresh],
  );

  return { timeline, isLoading, refresh, takeSnapshot, deleteStaleGroup };
}
