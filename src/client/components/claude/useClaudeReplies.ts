/**
 * difit fork (claude replies): the web UI's view of the Claude connection.
 *
 * `GET /api/claude/session` gives the browser token (kept in a ref, never in
 * storage) and tells whether the feature exists at all (404 on the static
 * site, `enabled: false` on a non-loopback bind). The thread statuses come
 * from `GET /api/claude/state`, refetched on `claudeChanged` through an own
 * `EventSource` on `/api/watch` (`useFileWatch` stays untouched).
 *
 * Follow-ups (R2): `queueFollowup(id)` is the only way a thread gets sent
 * without the button. It is called by `App.handleReplyToThread`, and the send
 * happens once the new `User` message shows up in `threads`. A thread update
 * without a queued id (server sync, import, another tab, Claude's reply)
 * never sends (R8.4).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  BROWSER_TOKEN_HEADER,
  type ClaudeConnectionState,
  type ClaudeSendRequest,
  type ClaudeSendResponse,
  type ClaudeSessionResponse,
  type ClaudeStateResponse,
  type ClaudeThreadView,
} from '../../../types/claudeReplies.js';
import type { DiffCommentThread, DiffSelection } from '../../../types/diff.js';
import type { WatchEvent } from '../../../types/watch.js';
import {
  STALL_AFTER_MS,
  countUnsent,
  hasClaudeMessage,
  isCovered,
  lastUserMessage,
  viewThread,
} from '../../../utils/claudeThreadRules.js';
import { resolveEventSourceUrl } from '../../utils/eventSourceUrl';

/** A queued follow-up that hasn't found its `User` message after this long is dropped. */
export const FOLLOWUP_TIMEOUT_MS = 5_000;

export type ClaudeSendResult =
  | { ok: true; response: ClaudeSendResponse }
  | { ok: false; error: string };

export interface ClaudeRepliesValue {
  /** False → render nothing (404, static site, non-loopback bind, still loading). */
  available: boolean;
  connection: ClaudeConnectionState | null;
  unsentCount: number;
  viewFor: (threadId: string) => ClaudeThreadView;
  sendAll: () => Promise<ClaudeSendResult>;
  queueFollowup: (threadId: string) => void;
}

interface UseClaudeRepliesOptions {
  /** The displayed diff's comment selection (the comment session key). */
  selection: DiffSelection | null;
  threads: DiffCommentThread[];
}

const UNSENT: ClaudeThreadView = { kind: 'unsent', note: null };

function parseWatchEvent(data: unknown): WatchEvent | null {
  if (typeof data !== 'string') return null;
  try {
    return JSON.parse(data) as WatchEvent;
  } catch {
    return null;
  }
}

async function errorText(response: Response): Promise<string> {
  if (response.status === 409) return 'Claude is not connected';
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === 'string' && body.error) return body.error;
  } catch {
    // Not JSON.
  }
  return 'send failed';
}

export function useClaudeReplies({
  selection,
  threads,
}: UseClaudeRepliesOptions): ClaudeRepliesValue {
  const [available, setAvailable] = useState(false);
  const [sessionConnection, setSessionConnection] = useState<ClaudeConnectionState | null>(null);
  const [state, setState] = useState<ClaudeStateResponse | null>(null);
  /** Follow-ups that failed, keyed by thread id, for the message they were meant for. */
  const [failedSends, setFailedSends] = useState<Record<string, string>>({});
  /** Re-render trigger for derived time (stall) and follow-up expiry. */
  const [now, setNow] = useState(() => Date.now());

  const tokenRef = useRef<string | null>(null);
  const versionRef = useRef(-1);
  const stateRequestRef = useRef(0);
  const mountedRef = useRef(true);
  const pendingRef = useRef(new Map<string, number>());
  const inFlightRef = useRef(new Set<string>());
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const threadsRef = useRef(threads);
  threadsRef.current = threads;
  const stateRef = useRef(state);
  stateRef.current = state;

  const loadSession = useCallback(async (): Promise<boolean> => {
    try {
      const response = await fetch('/api/claude/session', { cache: 'no-store' });
      if (!response.ok) {
        if (mountedRef.current && response.status !== 503) setAvailable(false);
        return false;
      }
      const body = (await response.json()) as Partial<ClaudeSessionResponse> | null;
      const connection = body?.connection;
      if (
        !mountedRef.current ||
        typeof body?.browserToken !== 'string' ||
        !connection ||
        connection.enabled !== true
      ) {
        if (mountedRef.current) setAvailable(false);
        return false;
      }
      tokenRef.current = body.browserToken;
      setSessionConnection(connection);
      setAvailable(true);
      return true;
    } catch {
      if (mountedRef.current) setAvailable(false);
      return false;
    }
  }, []);

  const refreshState = useCallback(async (): Promise<void> => {
    const requestId = ++stateRequestRef.current;
    const fetchState = async (): Promise<Response | null> => {
      const token = tokenRef.current;
      if (!token) return null;
      return fetch('/api/claude/state', {
        headers: { [BROWSER_TOKEN_HEADER]: token },
        cache: 'no-store',
      });
    };
    try {
      let response = await fetchState();
      if (response?.status === 403 && (await loadSession())) {
        // The server restarted on the same port: new tokens.
        response = await fetchState();
      }
      if (!response?.ok) return; // Keep the last known state.
      const body = (await response.json()) as ClaudeStateResponse;
      if (!mountedRef.current || requestId !== stateRequestRef.current) return;
      versionRef.current = body.version;
      setState(body);
    } catch {
      // Keep the last known state.
    }
  }, [loadSession]);

  useEffect(() => {
    mountedRef.current = true;
    void (async () => {
      if (await loadSession()) await refreshState();
    })();
    return () => {
      mountedRef.current = false;
    };
  }, [loadSession, refreshState]);

  // Own subscription, only once the feature exists.
  useEffect(() => {
    if (!available || typeof EventSource === 'undefined') return;
    const eventSource = new EventSource(resolveEventSourceUrl('/api/watch'));
    let opened = false;
    eventSource.onopen = () => {
      // After a reconnect, catch up on what was broadcast while we were away.
      if (opened) void refreshState();
      opened = true;
    };
    eventSource.onmessage = (message: MessageEvent) => {
      const event = parseWatchEvent(message.data);
      if (event?.type !== 'claudeChanged') return;
      // A smaller version means the server restarted; refetch then too.
      if (event.version !== versionRef.current) void refreshState();
    };
    return () => eventSource.close();
  }, [available, refreshState]);

  // Re-render when the next `sent` thread turns stalled.
  useEffect(() => {
    if (!state) return;
    let next = Infinity;
    for (const status of Object.values(state.threads)) {
      if (status.state !== 'sent') continue;
      const stallAt = Date.parse(status.sentAt) + STALL_AFTER_MS + 1;
      if (stallAt > now) next = Math.min(next, stallAt);
    }
    if (next === Infinity) return;
    const timer = setTimeout(() => setNow(Date.now()), next - now);
    return () => clearTimeout(timer);
  }, [state, now]);

  const post = useCallback(
    async (request: ClaudeSendRequest): Promise<ClaudeSendResult> => {
      const token = tokenRef.current;
      if (!token) return { ok: false, error: 'Claude replies are unavailable' };
      try {
        const response = await fetch('/api/claude/send', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [BROWSER_TOKEN_HEADER]: token },
          body: JSON.stringify(request),
        });
        if (!response.ok) return { ok: false, error: await errorText(response) };
        const body = (await response.json()) as ClaudeSendResponse;
        if (body.sent.length > 0 && mountedRef.current) {
          setFailedSends((previous) => {
            if (!body.sent.some((id) => id in previous)) return previous;
            const next = { ...previous };
            for (const id of body.sent) delete next[id];
            return next;
          });
        }
        await refreshState();
        return { ok: true, response: body };
      } catch {
        return { ok: false, error: 'send failed' };
      }
    },
    [refreshState],
  );

  const sendAll = useCallback(async (): Promise<ClaudeSendResult> => {
    const current = selectionRef.current;
    if (!current) return { ok: false, error: 'no diff loaded' };
    return post({ selection: current, threads: threadsRef.current, kind: 'batch' });
  }, [post]);

  const markFailed = useCallback((threadId: string, messageId: string) => {
    if (!mountedRef.current) return;
    setFailedSends((previous) =>
      previous[threadId] === messageId ? previous : { ...previous, [threadId]: messageId },
    );
  }, []);

  const connection = state?.connection ?? sessionConnection;
  const connected = available && connection?.connected === true;

  const queueFollowup = useCallback(
    (threadId: string) => {
      // R2.4: with no bridge client, the reply simply stays unsent and the button counts it.
      if (!connected) return;
      pendingRef.current.set(threadId, Date.now());
      // Wake the effect below if the threads don't change (e.g. an empty reply was ignored).
      setTimeout(() => {
        if (mountedRef.current) setNow(Date.now());
      }, FOLLOWUP_TIMEOUT_MS + 10);
    },
    [connected],
  );

  // Send queued follow-ups once their `User` message has landed in `threads`.
  useEffect(() => {
    const pending = pendingRef.current;
    if (pending.size === 0) return;
    const current = Date.now();
    for (const [threadId, queuedAt] of pending) {
      const thread = threads.find((candidate) => candidate.id === threadId);
      const last = thread ? lastUserMessage(thread) : null;
      if (!thread) {
        // Not on this diff (yet); give up after the timeout.
        if (current - queuedAt > FOLLOWUP_TIMEOUT_MS) pending.delete(threadId);
        continue;
      }
      if (!hasClaudeMessage(thread)) {
        // R2.2: a thread Claude hasn't answered waits for the button.
        pending.delete(threadId);
        continue;
      }
      if (!last || isCovered(thread, state?.threads[threadId])) {
        if (current - queuedAt > FOLLOWUP_TIMEOUT_MS) {
          pending.delete(threadId);
          if (last) markFailed(threadId, last.id);
        }
        continue;
      }
      const activeSelection = selection;
      if (!activeSelection || inFlightRef.current.has(threadId)) continue;
      pending.delete(threadId);
      inFlightRef.current.add(threadId);
      void post({
        selection: activeSelection,
        threads,
        kind: 'followup',
        threadIds: [threadId],
      }).then((result) => {
        inFlightRef.current.delete(threadId);
        const sent = result.ok && result.response.sent.includes(threadId);
        const inFlight =
          result.ok &&
          result.response.skipped.some((s) => s.threadId === threadId && s.reason === 'in-flight');
        if (!sent && !inFlight) markFailed(threadId, last.id);
      });
    }
  }, [threads, state, selection, now, post, markFailed]);

  const threadsById = useMemo(
    () => new Map(threads.map((thread) => [thread.id, thread])),
    [threads],
  );

  const viewFor = useCallback(
    (threadId: string): ClaudeThreadView => {
      const thread = threadsById.get(threadId);
      if (!thread || !state) return UNSENT;
      const view = viewThread(thread, state.threads[threadId], state.notes[threadId], now);
      if (view.kind === 'unsent' && view.note === null) {
        const failedFor = failedSends[threadId];
        const last = lastUserMessage(thread);
        if (failedFor !== undefined && last?.id === failedFor) {
          return { kind: 'unsent', note: 'send-failed' };
        }
      }
      return view;
    },
    [threadsById, state, failedSends, now],
  );

  const unsentCount = useMemo(
    () => (available ? countUnsent(threads, state?.threads ?? {}) : 0),
    [available, threads, state],
  );

  return useMemo(
    () => ({
      available,
      connection: available ? connection : null,
      unsentCount,
      viewFor,
      sendAll,
      queueFollowup,
    }),
    [available, connection, unsentCount, viewFor, sendAll, queueFollowup],
  );
}
