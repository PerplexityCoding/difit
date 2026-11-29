/**
 * difit fork (claude replies): which threads are unsent and what each thread
 * shows. Shared by the server (send selection) and the client (button count,
 * badges), so both apply the same rule. No Node or DOM imports.
 */
import type {
  ClaudeThreadNote,
  ClaudeThreadStatus,
  ClaudeThreadView,
} from '../types/claudeReplies.js';
import type { DiffCommentMessage, DiffCommentThread } from '../types/diff.js';

const USER_AUTHOR = 'User';
export const CLAUDE_AUTHOR = 'Claude';
/** A `sent` thread without a claim for longer than this is shown as stalled. */
export const STALL_AFTER_MS = 90_000;

/** Stored statuses never carry `stalled`; it is derived on read. */
export type StoredThreadStatus = Omit<ClaudeThreadStatus, 'stalled'>;

function isUserAuthor(author: string | undefined): boolean {
  return (author ?? '').trim() === USER_AUTHOR;
}

export function isClaudeAuthor(author: string | undefined): boolean {
  return (author ?? '').trim() === CLAUDE_AUTHOR;
}

/** The last message when it is authored exactly `User`; null otherwise. */
export function lastUserMessage(thread: DiffCommentThread): DiffCommentMessage | null {
  const last = thread.messages.at(-1);
  return last && isUserAuthor(last.author) ? last : null;
}

export function hasClaudeMessage(thread: DiffCommentThread): boolean {
  return thread.messages.some((message) => isClaudeAuthor(message.author));
}

/** FNV-1a (32 bit) of the body, hex. Detects edits; not a security measure. */
export function hashBody(body: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    hash ^= body.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

/** The trailing run of `User` messages: the ones an event marks `▶ NEW`. */
export function newUserMessageIds(thread: DiffCommentThread): Set<string> {
  const ids = new Set<string>();
  for (let i = thread.messages.length - 1; i >= 0; i--) {
    const message = thread.messages[i];
    if (!message || !isUserAuthor(message.author)) break;
    ids.add(message.id);
  }
  return ids;
}

/** True when the status was recorded for the thread's current last `User` message, unedited. */
export function isCovered(
  thread: DiffCommentThread,
  status: Pick<StoredThreadStatus, 'lastMessageId' | 'lastMessageHash'> | undefined,
): boolean {
  const last = lastUserMessage(thread);
  if (!last || !status) return false;
  return status.lastMessageId === last.id && status.lastMessageHash === hashBody(last.body);
}

/** A thread whose last message is authored `User` and isn't covered by a status. */
export function isUnsent(
  thread: DiffCommentThread,
  status: Pick<StoredThreadStatus, 'lastMessageId' | 'lastMessageHash'> | undefined,
): boolean {
  return lastUserMessage(thread) !== null && !isCovered(thread, status);
}

export function countUnsent(
  threads: readonly DiffCommentThread[],
  statuses: Readonly<Record<string, StoredThreadStatus | undefined>>,
): number {
  return threads.filter((thread) => isUnsent(thread, statuses[thread.id])).length;
}

export function isStalled(status: StoredThreadStatus, now: number): boolean {
  return status.state === 'sent' && now - Date.parse(status.sentAt) > STALL_AFTER_MS;
}

/** What a thread card shows, from the thread itself plus the server status and note. */
export function viewThread(
  thread: DiffCommentThread,
  status: StoredThreadStatus | undefined,
  note: ClaudeThreadNote | undefined,
  now: number,
): ClaudeThreadView {
  const last = lastUserMessage(thread);
  if (!last) {
    // Nothing to send: Claude (or another tool) wrote the last message.
    return status ? { kind: 'replied' } : { kind: 'unsent', note: null };
  }
  if (!status || status.lastMessageId !== last.id) {
    return { kind: 'unsent', note: note ?? null };
  }
  if (status.lastMessageHash !== hashBody(last.body)) {
    return { kind: 'unsent', note: 'edited' };
  }
  switch (status.state) {
    case 'sent':
      return { kind: 'sent', stalled: isStalled(status, now) };
    case 'working':
      return { kind: 'working' };
    case 'replied':
      return { kind: 'replied' };
  }
}
