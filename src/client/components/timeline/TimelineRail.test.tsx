import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimelineResponse } from '../../../types/localHistory.js';

import {
  commitPoint,
  livePoint,
  sha,
  snapshotInfo,
  snapshotPoint,
  staleGroup,
  timelineResponse,
} from './timelineFixtures';
import { describeSnapshotResult, TimelineRail } from './TimelineRail';

class MockEventSource {
  static instances: MockEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  close = vi.fn();
  constructor(public url: string) {
    MockEventSource.instances.push(this);
  }
  send(data: unknown): void {
    this.onmessage?.(new MessageEvent('message', { data: JSON.stringify(data) }));
  }
}

const PARENT = sha('0');
const HEAD = sha('1b');
const S1 = sha('2c');
const S2 = sha('3d');
const S3 = sha('4e');
const OLD_HEAD = sha('7f');
const short = (value: string) => value.slice(0, 7);

const BASE_POINTS = [
  commitPoint(HEAD, PARENT, { isHead: true, subject: 'fix login' }),
  snapshotPoint(S1, 1, HEAD),
  snapshotPoint(S2, 2, HEAD),
];
const TIMELINE = timelineResponse([...BASE_POINTS, livePoint()]);

const fetchMock = vi.fn<typeof fetch>();
let timelines: TimelineResponse[] = [];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

function serve(...responses: TimelineResponse[]): void {
  timelines = responses;
  let call = 0;
  fetchMock.mockImplementation(async (input, init) => {
    if (input === '/api/timeline') {
      return json(timelines[Math.min(call++, timelines.length - 1)]);
    }
    if (input === '/api/snapshots' && init?.method === 'POST') {
      return json({ status: 'skipped', reason: 'unchanged' });
    }
    if (typeof input === 'string' && input.startsWith('/api/snapshots/groups/')) {
      return json({ deleted: 2 });
    }
    return json({ error: 'unexpected' }, 500);
  });
}

function renderRail(props: { resolvedBase?: string; resolvedTarget?: string } = {}) {
  const onSelectDiff = vi.fn();
  const view = render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <TimelineRail
        resolvedBase={props.resolvedBase ?? short(HEAD)}
        resolvedTarget={props.resolvedTarget ?? '.'}
        onSelectDiff={onSelectDiff}
      />
    </HotkeysProvider>,
  );
  return { onSelectDiff, ...view };
}

async function findOption(pointId: string): Promise<HTMLElement> {
  await screen.findByTestId('timeline-rail');
  const option = screen
    .getAllByRole('option')
    .find((element) => element.dataset.pointId === pointId);
  if (!option) throw new Error(`no option for ${pointId}`);
  return option;
}

describe('TimelineRail', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', MockEventSource);
    window.localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('renders nothing when /api/timeline answers 404', async () => {
    fetchMock.mockResolvedValue(json({ error: 'Not found' }, 404));
    const { container } = renderRail();

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(container).toBeEmptyDOMElement();
  });

  it('highlights the initial `difit .` view as HEAD → live', async () => {
    serve(TIMELINE);
    renderRail();

    expect((await findOption('live')).dataset.highlight).toBe('selected');
    expect((await findOption(HEAD)).dataset.highlight).toBe('selected');
    expect((await findOption(S1)).dataset.highlight).toBe('in-range');
  });

  it('shows no highlight for a diff picked elsewhere', async () => {
    serve(TIMELINE);
    renderRail({ resolvedBase: short(HEAD), resolvedTarget: 'staged' });

    const options = await screen.findAllByRole('option');
    expect(options.every((option) => option.getAttribute('aria-selected') === 'false')).toBe(true);
  });

  it('selects a point against the previous one, with explicit shas', async () => {
    serve(TIMELINE);
    const { onSelectDiff } = renderRail();

    fireEvent.click(await findOption(S2));
    fireEvent.click(await findOption(HEAD));

    expect(onSelectDiff.mock.calls).toEqual([
      [{ baseCommitish: S1, targetCommitish: S2 }],
      [{ baseCommitish: PARENT, targetCommitish: HEAD }],
    ]);
  });

  it('builds a range with Ctrl/Cmd+click, anchored on the plainly clicked point', async () => {
    serve(TIMELINE);
    const { onSelectDiff, rerender } = renderRail();

    fireEvent.click(await findOption(S2));
    rerender(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <TimelineRail
          resolvedBase={short(S1)}
          resolvedTarget={short(S2)}
          onSelectDiff={onSelectDiff}
        />
      </HotkeysProvider>,
    );
    fireEvent.click(await findOption(HEAD), { ctrlKey: true });

    expect(onSelectDiff).toHaveBeenLastCalledWith({ baseCommitish: HEAD, targetCommitish: S2 });
  });

  it('does not resend the diff already shown', async () => {
    serve(TIMELINE);
    const { onSelectDiff } = renderRail({ resolvedBase: short(S1), resolvedTarget: short(S2) });

    fireEvent.click(await findOption(S2));
    expect(onSelectDiff).not.toHaveBeenCalled();
  });

  it('refetches on `timelineChanged` and keeps the displayed selection (no auto-follow)', async () => {
    const withS3 = timelineResponse([...BASE_POINTS, snapshotPoint(S3, 3, HEAD), livePoint()]);
    serve(TIMELINE, withS3);
    const { onSelectDiff } = renderRail({ resolvedBase: short(S1), resolvedTarget: short(S2) });
    expect((await findOption(S2)).dataset.highlight).toBe('selected');
    await waitFor(() => expect(MockEventSource.instances).toHaveLength(1));

    act(() => {
      MockEventSource.instances[0]?.send({
        type: 'timelineChanged',
        fingerprint: withS3.fingerprint,
        timestamp: '',
      });
    });

    const s3 = await findOption(S3);
    expect(s3.querySelector('[data-testid="timeline-point-pulse"]')).not.toBeNull();
    expect((await findOption(S2)).dataset.highlight).toBe('selected');
    expect(onSelectDiff).not.toHaveBeenCalled();
  });

  it('clears the highlight when the selected points disappear', async () => {
    serve(TIMELINE);
    const { rerender, onSelectDiff } = renderRail({
      resolvedBase: short(S1),
      resolvedTarget: short(S2),
    });
    await findOption(S2);

    timelines = [timelineResponse([BASE_POINTS[0]!, livePoint()])];
    fetchMock.mockImplementation(async () => json(timelines[0]));
    act(() => {
      MockEventSource.instances[0]?.send({
        type: 'timelineChanged',
        fingerprint: 'x',
        timestamp: '',
      });
    });
    rerender(
      <HotkeysProvider initiallyActiveScopes={['navigation']}>
        <TimelineRail
          resolvedBase={short(S1)}
          resolvedTarget={short(S2)}
          onSelectDiff={onSelectDiff}
        />
      </HotkeysProvider>,
    );

    await waitFor(() => expect(screen.getAllByRole('option')).toHaveLength(2));
    expect(
      screen.getAllByRole('option').every((o) => o.getAttribute('aria-selected') === 'false'),
    ).toBe(true);
  });

  it('collapses to a strip and remembers it', async () => {
    serve(TIMELINE);
    const { unmount } = renderRail();
    fireEvent.click(await screen.findByRole('button', { name: 'Collapse the history' }));

    expect(screen.getByTestId('timeline-rail').style.width).toBe('32px');
    expect(window.localStorage.getItem('difit.timelineRailCollapsed')).toBe('true');
    unmount();

    renderRail();
    expect(await screen.findByRole('button', { name: 'Expand the history' })).toBeInTheDocument();
    expect(screen.getByTestId('timeline-rail')).toHaveAttribute('data-collapsed', 'true');
    // The dots stay clickable.
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('survives a localStorage that throws', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    serve(TIMELINE);
    renderRail();

    expect(await screen.findByRole('button', { name: 'Collapse the history' })).toBeInTheDocument();
    vi.restoreAllMocks();
  });

  it('takes a snapshot and shows the result inline', async () => {
    serve(TIMELINE);
    renderRail();

    fireEvent.click(await screen.findByRole('button', { name: 'Take a snapshot' }));

    expect(await screen.findByRole('status')).toHaveTextContent('No changes since #2');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/snapshots',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('shows a notice while a rebase is in progress', async () => {
    serve(timelineResponse([...BASE_POINTS, livePoint()], { operationInProgress: 'rebase' }));
    renderRail();

    expect(await screen.findByRole('note')).toHaveTextContent(
      'Snapshots paused (rebase in progress)',
    );
  });

  it('lists stale groups, selects their snapshots and deletes them after confirmation', async () => {
    const T1 = sha('e5');
    const T2 = sha('f6');
    serve(
      timelineResponse([...BASE_POINTS, livePoint()], {
        staleGroups: [
          staleGroup(OLD_HEAD, [snapshotInfo(T1, 1, OLD_HEAD), snapshotInfo(T2, 2, OLD_HEAD)]),
        ],
      }),
    );
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    const { onSelectDiff } = renderRail();

    fireEvent.click(await screen.findByRole('button', { name: /^previous HEAD 7f7f7f7 \(2\)/ }));
    fireEvent.click(await findOption(T1));
    expect(onSelectDiff).toHaveBeenLastCalledWith({ baseCommitish: OLD_HEAD, targetCommitish: T1 });

    fireEvent.click(screen.getByRole('button', { name: /Delete the snapshots/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(`/api/snapshots/groups/${OLD_HEAD}`, {
        method: 'DELETE',
      }),
    );
  });

  it('steps the selection with `<` and `>`', async () => {
    serve(TIMELINE);
    const { onSelectDiff } = renderRail({ resolvedBase: short(S1), resolvedTarget: short(S2) });
    await findOption(S2);

    fireEvent.keyDown(document.body, { key: '<', shiftKey: true });
    fireEvent.keyUp(document.body, { key: '<', shiftKey: true });
    expect(onSelectDiff).toHaveBeenLastCalledWith({ baseCommitish: HEAD, targetCommitish: S1 });

    fireEvent.keyDown(document.body, { key: '>', shiftKey: true });
    fireEvent.keyUp(document.body, { key: '>', shiftKey: true });
    expect(onSelectDiff).toHaveBeenLastCalledWith({ baseCommitish: S2, targetCommitish: '.' });
  });
});

describe('describeSnapshotResult', () => {
  it.each([
    [null, null, 'Snapshot failed'],
    [{ status: 'skipped', reason: 'unchanged' } as const, 6, 'No changes since #6'],
    [
      { status: 'skipped', reason: 'unchanged' } as const,
      null,
      'No changes since the last snapshot',
    ],
    [{ status: 'skipped', reason: 'clean' } as const, null, 'No changes since HEAD'],
    [
      { status: 'skipped', reason: 'too-many-untracked', detail: '6000 files' } as const,
      null,
      'Too many untracked files: 6000 files',
    ],
    [{ status: 'skipped', reason: 'operation-in-progress' } as const, null, 'Snapshots are paused'],
    [
      { status: 'skipped', reason: 'conflict' } as const,
      null,
      'Another snapshot was being written, try again',
    ],
  ])('%j', (result, latestSeq, expected) => {
    expect(describeSnapshotResult(result, latestSeq)).toBe(expected);
  });

  it('names a created snapshot and its skipped files', () => {
    const snapshot = snapshotInfo(S3, 7, HEAD, { skippedFiles: 2 });
    expect(
      describeSnapshotResult({ status: 'created', snapshot, pruned: 0, skippedPaths: [] }, 6),
    ).toBe('Snapshot #7 created (2 large files left out)');
  });
});
