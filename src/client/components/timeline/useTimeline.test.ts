import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SnapshotResult, TimelineResponse } from '../../../types/localHistory.js';

import { useTimeline } from './useTimeline.js';

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = vi.fn();

  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }

  open(): void {
    this.onopen?.(new Event('open'));
  }

  send(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}

function timeline(fingerprint: string): TimelineResponse {
  return {
    version: 1,
    head: { sha: 'a'.repeat(40), branch: 'main', detached: false, unborn: false },
    baseRef: null,
    points: [
      { kind: 'live', id: 'live', sameAsPrevious: false, untrackedIncluded: true, warning: null },
    ],
    omittedCommits: 0,
    operationInProgress: null,
    staleGroups: [],
    fingerprint,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const fetchMock = vi.fn<typeof fetch>();

function timelineCalls(): number {
  return fetchMock.mock.calls.filter(([url]) => url === '/api/timeline').length;
}

/** Answers `/api/timeline` with the given fingerprints in turn (the last one repeats). */
function serveTimelines(...fingerprints: string[]): void {
  let call = 0;
  fetchMock.mockImplementation(async (input) => {
    if (input === '/api/timeline') {
      const fingerprint = fingerprints[Math.min(call++, fingerprints.length - 1)] ?? 'none';
      return jsonResponse(timeline(fingerprint));
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  });
}

async function renderReady() {
  const hook = renderHook(() => useTimeline());
  await waitFor(() => expect(hook.result.current.timeline).not.toBeNull());
  await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));
  return hook;
}

describe('useTimeline', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', MockEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('loads the timeline and subscribes to /api/watch', async () => {
    serveTimelines('head:s1');
    const { result } = await renderReady();

    expect(result.current.isLoading).toBe(false);
    expect(result.current.timeline?.fingerprint).toBe('head:s1');
    expect(MockEventSource.instances[0]?.url).toBe('/api/watch');
  });

  it.each([404, 400, 500])('returns null and opens no stream on HTTP %i', async (status) => {
    fetchMock.mockResolvedValue(jsonResponse({ error: 'nope' }, status));
    const { result } = renderHook(() => useTimeline());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.timeline).toBeNull();
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('returns null when the request itself fails', async () => {
    fetchMock.mockRejectedValue(new TypeError('network down'));
    const { result } = renderHook(() => useTimeline());

    await waitFor(() => expect(result.current.isLoading).toBe(false));
    expect(result.current.timeline).toBeNull();
  });

  it('refetches on `timelineChanged` with a new fingerprint', async () => {
    serveTimelines('head:s1', 'head:s1:s2');
    const { result } = await renderReady();

    act(() => {
      MockEventSource.instances[0]?.send({
        type: 'timelineChanged',
        fingerprint: 'head:s1:s2',
        timestamp: new Date().toISOString(),
      });
    });

    await waitFor(() => expect(result.current.timeline?.fingerprint).toBe('head:s1:s2'));
    expect(timelineCalls()).toBe(2);
  });

  it('skips the refetch when the fingerprint is the one already shown', async () => {
    serveTimelines('head:s1');
    await renderReady();

    act(() => {
      MockEventSource.instances[0]?.send({
        type: 'timelineChanged',
        fingerprint: 'head:s1',
        timestamp: new Date().toISOString(),
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timelineCalls()).toBe(1);
  });

  it('refetches on `reload` (the live point may have changed) and ignores other events', async () => {
    serveTimelines('head:s1');
    await renderReady();
    const stream = MockEventSource.instances[0];

    act(() => {
      stream?.send({ type: 'commentsChanged', version: 2, timestamp: '' });
      stream?.onmessage?.(new MessageEvent('message', { data: 'not json' }));
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timelineCalls()).toBe(1);

    act(() => {
      stream?.send({ type: 'reload', diffMode: 'dot', changeType: 'file', timestamp: '' });
    });
    await waitFor(() => expect(timelineCalls()).toBe(2));
  });

  it('refetches after the stream reconnects, not on the first open', async () => {
    serveTimelines('head:s1');
    await renderReady();
    const stream = MockEventSource.instances[0];

    act(() => stream?.open());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(timelineCalls()).toBe(1);

    act(() => stream?.open());
    await waitFor(() => expect(timelineCalls()).toBe(2));
  });

  it('closes the stream on unmount', async () => {
    serveTimelines('head:s1');
    const { unmount } = await renderReady();

    unmount();
    expect(MockEventSource.instances[0]?.close).toHaveBeenCalled();
  });

  describe('takeSnapshot', () => {
    it('posts a `ui` snapshot request and refreshes after a creation', async () => {
      const created = {
        status: 'created',
        pruned: 0,
        skippedPaths: [],
        snapshot: { seq: 3 },
      } as unknown as SnapshotResult;
      let timelineCall = 0;
      fetchMock.mockImplementation(async (input) => {
        if (input === '/api/snapshots') return jsonResponse(created, 201);
        timelineCall += 1;
        return jsonResponse(timeline(timelineCall === 1 ? 'head' : 'head:s3'));
      });
      const { result } = await renderReady();

      let snapshotResult: SnapshotResult | null = null;
      await act(async () => {
        snapshotResult = await result.current.takeSnapshot('before refactor');
      });

      expect(snapshotResult).toEqual(created);
      const post = fetchMock.mock.calls.find(([url]) => url === '/api/snapshots');
      expect(post?.[1]).toMatchObject({ method: 'POST', body: '{"label":"before refactor"}' });
      expect(result.current.timeline?.fingerprint).toBe('head:s3');
    });

    it('returns a skip without refetching', async () => {
      const skipped: SnapshotResult = { status: 'skipped', reason: 'unchanged' };
      fetchMock.mockImplementation(async (input) =>
        input === '/api/snapshots' ? jsonResponse(skipped) : jsonResponse(timeline('head')),
      );
      const { result } = await renderReady();

      let snapshotResult: SnapshotResult | null = null;
      await act(async () => {
        snapshotResult = await result.current.takeSnapshot();
      });

      expect(snapshotResult).toEqual(skipped);
      expect(fetchMock.mock.calls.find(([url]) => url === '/api/snapshots')?.[1]?.body).toBe('{}');
      expect(timelineCalls()).toBe(1);
    });

    it('returns null when the request fails', async () => {
      fetchMock.mockImplementation(async (input) =>
        input === '/api/snapshots'
          ? jsonResponse({ error: 'boom' }, 500)
          : jsonResponse(timeline('head')),
      );
      const { result } = await renderReady();

      let snapshotResult: SnapshotResult | null = { status: 'skipped', reason: 'clean' };
      await act(async () => {
        snapshotResult = await result.current.takeSnapshot();
      });

      expect(snapshotResult).toBeNull();
    });
  });
});
