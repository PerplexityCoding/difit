import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ClaudeSendRequest,
  ClaudeSendResponse,
  ClaudeStateResponse,
} from '../../../types/claudeReplies.js';
import type { DiffCommentThread, DiffSelection } from '../../../types/diff.js';
import { hashBody } from '../../../utils/claudeThreadRules.js';

import { makeConnection, makeState, makeStatus, makeThread } from './claudeTestFixtures.js';
import { FOLLOWUP_TIMEOUT_MS, useClaudeReplies } from './useClaudeReplies.js';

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

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const selection: DiffSelection = { baseCommitish: 'HEAD', targetCommitish: '.' };
const fetchMock = vi.fn<typeof fetch>();

interface Server {
  session: { status: number; body: unknown };
  state: ClaudeStateResponse;
  send: (request: ClaudeSendRequest) => { status: number; body: unknown };
  sends: ClaudeSendRequest[];
  stateCalls: number;
}

function serve(overrides: Partial<Server> = {}): Server {
  const server: Server = {
    session: { status: 200, body: { browserToken: 'tok', connection: makeConnection(true) } },
    state: makeState(1, true),
    send: (request) => ({
      status: 200,
      body: {
        requestIds: ['r1-1'],
        sent: request.threadIds ?? request.threads.map((t) => t.id),
        skipped: [],
      } satisfies ClaudeSendResponse,
    }),
    sends: [],
    stateCalls: 0,
    ...overrides,
  };
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url === '/api/claude/session') {
      return jsonResponse(server.session.body, server.session.status);
    }
    if (url === '/api/claude/state') {
      server.stateCalls += 1;
      const headers = new Headers(init?.headers);
      if (headers.get('x-difit-token') !== 'tok') return jsonResponse({ error: 'no' }, 403);
      return jsonResponse(server.state);
    }
    if (url === '/api/claude/send') {
      const request = JSON.parse(String(init?.body)) as ClaudeSendRequest;
      server.sends.push(request);
      const { status, body } = server.send(request);
      return jsonResponse(body, status);
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  });
  return server;
}

async function renderReady(initialThreads: DiffCommentThread[]) {
  const hook = renderHook(
    ({ threads }: { threads: DiffCommentThread[] }) => useClaudeReplies({ selection, threads }),
    { initialProps: { threads: initialThreads } },
  );
  await waitFor(() => expect(hook.result.current.available).toBe(true));
  await waitFor(() => expect(hook.result.current.connection?.bridges).toHaveLength(1));
  return hook;
}

const answered = makeThread('t1', [
  ['m1', 'User', 'why?'],
  ['m2', 'Claude', 'because'],
]);

describe('useClaudeReplies', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('EventSource', MockEventSource);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a 404 (static site, older server)', { status: 404, body: { error: 'nope' } }],
    [
      'enabled: false (non-loopback bind)',
      { status: 200, body: { browserToken: '', connection: { enabled: false } } },
    ],
  ])('is unavailable on %s and opens no stream', async (_name, session) => {
    serve({ session });
    const { result } = renderHook(() => useClaudeReplies({ selection, threads: [] }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(result.current.available).toBe(false);
    expect(result.current.connection).toBeNull();
    expect(MockEventSource.instances).toHaveLength(0);
  });

  it('counts unsent threads from the client threads plus the server statuses', async () => {
    const sentThread = makeThread('t2', [['m3', 'User', 'rename it']]);
    serve({
      state: makeState(1, true, { t2: makeStatus('t2', 'm3', hashBody('rename it')) }),
    });
    const fresh = makeThread('t3', [['m4', 'User', 'new']]);
    const { result } = await renderReady([answered, sentThread, fresh]);

    await waitFor(() =>
      expect(result.current.viewFor('t2')).toEqual({ kind: 'sent', stalled: false }),
    );
    expect(result.current.unsentCount).toBe(1);
    expect(result.current.viewFor('t3')).toEqual({ kind: 'unsent', note: null });
    expect(result.current.viewFor('t1')).toEqual({ kind: 'unsent', note: null });
  });

  it('refetches the state on `claudeChanged` with a new version only', async () => {
    const server = serve();
    await renderReady([]);
    const stream = MockEventSource.instances[0];
    expect(stream?.url).toBe('/api/watch');
    await waitFor(() => expect(server.stateCalls).toBe(1));

    act(() => stream?.send({ type: 'claudeChanged', version: 1, timestamp: '' }));
    act(() => stream?.send({ type: 'commentsChanged', version: 9, timestamp: '' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.stateCalls).toBe(1);

    server.state = makeState(2, false);
    act(() => stream?.send({ type: 'claudeChanged', version: 2, timestamp: '' }));
    await waitFor(() => expect(server.stateCalls).toBe(2));
  });

  it('reloads the session when the token was rejected (server restarted)', async () => {
    let token = 'old';
    const server = serve();
    const inner = fetchMock.getMockImplementation();
    fetchMock.mockImplementation(async (input, init) => {
      if (String(input) === '/api/claude/session') {
        return jsonResponse({ browserToken: token, connection: makeConnection(true) });
      }
      return inner ? inner(input, init) : jsonResponse({}, 500);
    });
    const { result } = renderHook(() => useClaudeReplies({ selection, threads: [] }));
    await waitFor(() => expect(result.current.available).toBe(true));
    await waitFor(() => expect(server.stateCalls).toBe(2)); // 403, a session reload, 403 again

    token = 'tok';
    server.state = makeState(5, true);
    act(() =>
      MockEventSource.instances[0]?.send({ type: 'claudeChanged', version: 5, timestamp: '' }),
    );
    await waitFor(() => expect(server.stateCalls).toBe(4)); // 403, then the retry with the new token
    await waitFor(() => expect(result.current.connection?.bridges).toHaveLength(1));
  });

  it('sendAll posts the displayed selection and the client threads as a batch', async () => {
    const server = serve();
    const fresh = makeThread('t3', [['m4', 'User', 'new']]);
    const { result } = await renderReady([fresh]);

    let outcome: Awaited<ReturnType<typeof result.current.sendAll>> | null = null;
    await act(async () => {
      outcome = await result.current.sendAll();
    });

    expect(outcome).toEqual({
      ok: true,
      response: { requestIds: ['r1-1'], sent: ['t3'], skipped: [] },
    });
    expect(server.sends).toEqual([{ selection, threads: [fresh], kind: 'batch' }]);
    const sendCall = fetchMock.mock.calls.find(([url]) => url === '/api/claude/send');
    const headers = new Headers(sendCall?.[1]?.headers);
    expect(headers.get('x-difit-token')).toBe('tok');
    expect(headers.get('content-type')).toBe('application/json');
  });

  it('sendAll reports a 409 as "Claude is not connected"', async () => {
    serve({ send: () => ({ status: 409, body: { error: 'Claude is not connected' } }) });
    const { result } = await renderReady([]);
    let outcome: unknown = null;
    await act(async () => {
      outcome = await result.current.sendAll();
    });
    expect(outcome).toEqual({ ok: false, error: 'Claude is not connected' });
  });

  it('sends a queued follow-up once the new User message is in the threads', async () => {
    const server = serve();
    const hook = await renderReady([answered]);

    act(() => hook.result.current.queueFollowup('t1'));
    expect(server.sends).toHaveLength(0);

    const replied = makeThread('t1', [
      ['m1', 'User', 'why?'],
      ['m2', 'Claude', 'because'],
      ['m5', 'User', 'then document it'],
    ]);
    hook.rerender({ threads: [replied] });

    await waitFor(() => expect(server.sends).toHaveLength(1));
    expect(server.sends[0]).toEqual({
      selection,
      threads: [replied],
      kind: 'followup',
      threadIds: ['t1'],
    });

    // Sent once only, even when the threads change again.
    hook.rerender({ threads: [{ ...replied }] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.sends).toHaveLength(1);
  });

  it('never sends on a thread update without a queued id (server sync, import, Claude)', async () => {
    const server = serve();
    const hook = await renderReady([answered]);

    hook.rerender({
      threads: [
        makeThread('t1', [
          ['m1', 'User', 'why?'],
          ['m2', 'Claude', 'because'],
          ['m5', 'User', 'synced from another tab'],
        ]),
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.sends).toHaveLength(0);
  });

  it('never auto-sends a thread Claude has not answered yet', async () => {
    const server = serve();
    const fresh = makeThread('t3', [['m4', 'User', 'new']]);
    const hook = await renderReady([fresh]);

    act(() => hook.result.current.queueFollowup('t3'));
    hook.rerender({
      threads: [
        makeThread('t3', [
          ['m4', 'User', 'new'],
          ['m6', 'User', 'more'],
        ]),
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.sends).toHaveLength(0);
    expect(hook.result.current.unsentCount).toBe(1);
  });

  it('does not queue a follow-up while no bridge is connected', async () => {
    const server = serve({
      session: { status: 200, body: { browserToken: 'tok', connection: makeConnection(false) } },
      state: makeState(1, false),
    });
    const hook = renderHook(
      ({ threads }: { threads: DiffCommentThread[] }) => useClaudeReplies({ selection, threads }),
      { initialProps: { threads: [answered] } },
    );
    await waitFor(() => expect(hook.result.current.available).toBe(true));
    await waitFor(() => expect(server.stateCalls).toBe(1));

    act(() => hook.result.current.queueFollowup('t1'));
    hook.rerender({
      threads: [
        makeThread('t1', [
          ['m1', 'User', 'why?'],
          ['m2', 'Claude', 'because'],
          ['m5', 'User', 'again'],
        ]),
      ],
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(server.sends).toHaveLength(0);
    expect(hook.result.current.unsentCount).toBe(1);
  });

  it('marks a failed follow-up as `send-failed` for that message only', async () => {
    serve({ send: () => ({ status: 409, body: { error: 'Claude is not connected' } }) });
    const hook = await renderReady([answered]);

    act(() => hook.result.current.queueFollowup('t1'));
    const replied = makeThread('t1', [
      ['m1', 'User', 'why?'],
      ['m2', 'Claude', 'because'],
      ['m5', 'User', 'then document it'],
    ]);
    hook.rerender({ threads: [replied] });
    await waitFor(() =>
      expect(hook.result.current.viewFor('t1')).toEqual({ kind: 'unsent', note: 'send-failed' }),
    );
    expect(hook.result.current.unsentCount).toBe(1);

    // A newer message is a new candidate: the old failure no longer applies.
    hook.rerender({
      threads: [
        makeThread('t1', [
          ['m1', 'User', 'why?'],
          ['m2', 'Claude', 'because'],
          ['m5', 'User', 'then document it'],
          ['m7', 'User', 'and the README'],
        ]),
      ],
    });
    expect(hook.result.current.viewFor('t1')).toEqual({ kind: 'unsent', note: null });
  });

  it('drops a queued follow-up whose message never shows up, after the timeout', async () => {
    const server = serve();
    const hook = await renderReady([answered]);
    vi.useFakeTimers({ shouldAdvanceTime: true });

    act(() => hook.result.current.queueFollowup('t1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(FOLLOWUP_TIMEOUT_MS + 50);
    });

    // A late message no longer triggers a send.
    hook.rerender({
      threads: [
        makeThread('t1', [
          ['m1', 'User', 'why?'],
          ['m2', 'Claude', 'because'],
          ['m5', 'User', 'late'],
        ]),
      ],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30);
    });
    expect(server.sends).toHaveLength(0);
  });

  it('shows a sent thread as stalled once 90 s have passed', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const thread = makeThread('t2', [['m3', 'User', 'rename it']]);
    serve({
      state: makeState(1, true, {
        t2: makeStatus(
          't2',
          'm3',
          hashBody('rename it'),
          'sent',
          new Date(Date.now() - 80_000).toISOString(),
        ),
      }),
    });
    const { result } = await renderReady([thread]);
    await waitFor(() =>
      expect(result.current.viewFor('t2')).toEqual({ kind: 'sent', stalled: false }),
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(11_000);
    });
    expect(result.current.viewFor('t2')).toEqual({ kind: 'sent', stalled: true });
  });

  it('closes the stream on unmount', async () => {
    serve();
    const { unmount } = await renderReady([]);
    unmount();
    expect(MockEventSource.instances[0]?.close).toHaveBeenCalled();
  });
});
