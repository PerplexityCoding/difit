/**
 * difit fork (claude replies): per-thread status, in memory, one per server.
 * Pure functions over an immutable state; every change bumps `version`.
 *
 *   (unsent) ──send──▶ sent ──claim──▶ working ──reply──▶ replied
 *   sent/working ──ackTimeout / bridgeGone──▶ (unsent, note "disconnected")
 *   any ──new User message or edit──▶ (unsent), derived by `viewThread`
 */
import type {
  ClaudeStateResponse,
  ClaudeThreadNote,
  ClaudeThreadStatus,
  ClaudeSendSkipReason,
} from '../../types/claudeReplies.js';
import type { DiffCommentThread } from '../../types/diff.js';
import {
  hashBody,
  isCovered,
  isStalled,
  lastUserMessage,
  type StoredThreadStatus,
} from '../../utils/claudeThreadRules.js';

export interface ThreadStatusState {
  version: number;
  statuses: Readonly<Record<string, StoredThreadStatus>>;
  notes: Readonly<Record<string, ClaudeThreadNote>>;
}

export const EMPTY_THREAD_STATUS: ThreadStatusState = { version: 0, statuses: {}, notes: {} };

export interface SendCandidate {
  thread: DiffCommentThread;
  lastMessageId: string;
  lastMessageHash: string;
}

/** Splits candidates into sendable threads and skipped ones (R6.4, R8.2, R8.5). */
export function selectSendable(
  state: ThreadStatusState,
  threads: readonly DiffCommentThread[],
): {
  sendable: SendCandidate[];
  skipped: Array<{ threadId: string; reason: ClaudeSendSkipReason }>;
} {
  const sendable: SendCandidate[] = [];
  const skipped: Array<{ threadId: string; reason: ClaudeSendSkipReason }> = [];
  for (const thread of threads) {
    const last = lastUserMessage(thread);
    if (!last) {
      skipped.push({ threadId: thread.id, reason: 'not-user' });
      continue;
    }
    if (isCovered(thread, state.statuses[thread.id])) {
      skipped.push({ threadId: thread.id, reason: 'in-flight' });
      continue;
    }
    sendable.push({ thread, lastMessageId: last.id, lastMessageHash: hashBody(last.body) });
  }
  return { sendable, skipped };
}

function without<T>(record: Readonly<Record<string, T>>, keys: Iterable<string>) {
  const next = { ...record };
  for (const key of keys) delete next[key];
  return next;
}

export function applySend(
  state: ThreadStatusState,
  requestId: string,
  candidates: readonly SendCandidate[],
  now: number,
): ThreadStatusState {
  if (candidates.length === 0) return state;
  const statuses = { ...state.statuses };
  const sentAt = new Date(now).toISOString();
  for (const candidate of candidates) {
    statuses[candidate.thread.id] = {
      threadId: candidate.thread.id,
      state: 'sent',
      requestId,
      lastMessageId: candidate.lastMessageId,
      lastMessageHash: candidate.lastMessageHash,
      sentAt,
      claimedAt: null,
      repliedAt: null,
    };
  }
  return {
    version: state.version + 1,
    statuses,
    notes: without(
      state.notes,
      candidates.map((c) => c.thread.id),
    ),
  };
}

/** Threads of `requestId` still `sent` go back to unsent with the "disconnected" note. */
export function applyAckTimeout(state: ThreadStatusState, requestId: string): ThreadStatusState {
  const ids = Object.values(state.statuses)
    .filter((s) => s.requestId === requestId && s.state === 'sent')
    .map((s) => s.threadId);
  return dropWithNote(state, ids);
}

/** Every `sent` or `working` thread goes back to unsent with the "disconnected" note. */
export function applyBridgeGone(state: ThreadStatusState): ThreadStatusState {
  const ids = Object.values(state.statuses)
    .filter((s) => s.state === 'sent' || s.state === 'working')
    .map((s) => s.threadId);
  return dropWithNote(state, ids);
}

function dropWithNote(state: ThreadStatusState, ids: string[]): ThreadStatusState {
  if (ids.length === 0) return state;
  const notes = { ...state.notes };
  for (const id of ids) notes[id] = 'disconnected';
  return { version: state.version + 1, statuses: without(state.statuses, ids), notes };
}

export function applyClaim(
  state: ThreadStatusState,
  threadIds: readonly string[],
  now: number,
): { state: ThreadStatusState; claimed: string[]; unknown: string[] } {
  const claimed: string[] = [];
  const unknown: string[] = [];
  const statuses = { ...state.statuses };
  let changed = false;
  for (const id of new Set(threadIds)) {
    const status = statuses[id];
    if (status?.state === 'sent') {
      statuses[id] = { ...status, state: 'working', claimedAt: new Date(now).toISOString() };
      changed = true;
      claimed.push(id);
    } else if (status?.state === 'working') {
      claimed.push(id);
    } else {
      unknown.push(id);
    }
  }
  return {
    state: changed ? { ...state, version: state.version + 1, statuses } : state,
    claimed,
    unknown,
  };
}

/**
 * Any status → replied. A reply on a thread without a status (Claude found it
 * through get_comments) records one for the thread's current last User message.
 */
export function applyReply(
  state: ThreadStatusState,
  thread: DiffCommentThread,
  now: number,
): ThreadStatusState {
  const existing = state.statuses[thread.id];
  const repliedAt = new Date(now).toISOString();
  const last = lastUserMessage(thread);
  const base: StoredThreadStatus = existing ?? {
    threadId: thread.id,
    state: 'replied',
    requestId: 'direct',
    lastMessageId: last?.id ?? '',
    lastMessageHash: last ? hashBody(last.body) : '',
    sentAt: repliedAt,
    claimedAt: null,
    repliedAt,
  };
  return {
    version: state.version + 1,
    statuses: { ...state.statuses, [thread.id]: { ...base, state: 'replied', repliedAt } },
    notes: without(state.notes, [thread.id]),
  };
}

/** Statuses with the derived `stalled` flag, for `GET /api/claude/state`. */
export function snapshotState(
  state: ThreadStatusState,
  now: number,
): Pick<ClaudeStateResponse, 'version' | 'threads' | 'notes'> {
  const threads: Record<string, ClaudeThreadStatus> = {};
  for (const [id, status] of Object.entries(state.statuses)) {
    threads[id] = { ...status, stalled: isStalled(status, now) };
  }
  return { version: state.version, threads, notes: { ...state.notes } };
}
