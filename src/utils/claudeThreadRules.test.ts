import { describe, expect, it } from 'vitest';

import type { DiffCommentThread } from '../types/diff.js';

import {
  countUnsent,
  hashBody,
  isUnsent,
  newUserMessageIds,
  STALL_AFTER_MS,
  viewThread,
  type StoredThreadStatus,
} from './claudeThreadRules.js';

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

function thread(
  id: string,
  messages: Array<[string, string | undefined, string]>,
): DiffCommentThread {
  return {
    id,
    filePath: 'src/a.ts',
    createdAt: '2026-11-29T10:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
    position: { side: 'new', line: 3 },
    messages: messages.map(([mid, author, body]) => ({
      id: mid,
      author,
      body,
      createdAt: '2026-11-29T10:00:00.000Z',
      updatedAt: '2026-11-29T10:00:00.000Z',
    })),
  };
}

function status(over: Partial<StoredThreadStatus> & { lastMessageId: string; body: string }) {
  const { body, ...rest } = over;
  return {
    threadId: 't',
    state: 'sent',
    requestId: 'r1',
    lastMessageHash: hashBody(body),
    sentAt: new Date(T0).toISOString(),
    claimedAt: null,
    repliedAt: null,
    ...rest,
  } satisfies StoredThreadStatus;
}

describe('the unsent rule', () => {
  it('counts only threads whose last message is authored exactly User', () => {
    const threads = [
      thread('a', [['m1', 'User', 'rename it']]),
      thread('b', [['m2', ' User ', 'trimmed author']]),
      thread('c', [
        ['m3', 'User', 'why?'],
        ['m4', 'Claude', 'because'],
      ]),
      thread('d', [['m5', 'Codex', 'from another tool']]),
      thread('e', [['m6', undefined, 'no author']]),
      thread('f', []),
      thread('g', [['m7', 'user', 'lowercase']]),
    ];
    expect(threads.filter((t) => isUnsent(t, undefined)).map((t) => t.id)).toEqual(['a', 'b']);
  });

  it('excludes a thread covered by a status for the same message and body', () => {
    const t = thread('a', [['m1', 'User', 'rename it']]);
    expect(countUnsent([t], { a: status({ lastMessageId: 'm1', body: 'rename it' }) })).toBe(0);
    expect(countUnsent([t], { a: status({ lastMessageId: 'm1', body: 'old text' }) })).toBe(1);
    expect(countUnsent([t], { a: status({ lastMessageId: 'm0', body: 'rename it' }) })).toBe(1);
  });

  it('marks the trailing run of User messages as new', () => {
    const t = thread('a', [
      ['m1', 'User', 'q'],
      ['m2', 'Claude', 'a'],
      ['m3', 'User', 'follow-up'],
      ['m4', 'User', 'and another'],
    ]);
    expect([...newUserMessageIds(t)]).toEqual(['m4', 'm3']);
  });
});

describe('viewThread', () => {
  const t = thread('a', [['m1', 'User', 'rename it']]);

  it('is unsent without a status, with the server note if any', () => {
    expect(viewThread(t, undefined, undefined, T0)).toEqual({ kind: 'unsent', note: null });
    expect(viewThread(t, undefined, 'disconnected', T0)).toEqual({
      kind: 'unsent',
      note: 'disconnected',
    });
  });

  it('stalls a sent thread after 90 s, not before', () => {
    const s = status({ lastMessageId: 'm1', body: 'rename it' });
    expect(viewThread(t, s, undefined, T0 + 89_000)).toEqual({ kind: 'sent', stalled: false });
    expect(viewThread(t, s, undefined, T0 + STALL_AFTER_MS + 1000)).toEqual({
      kind: 'sent',
      stalled: true,
    });
  });

  it('shows working and replied', () => {
    expect(
      viewThread(
        t,
        status({ lastMessageId: 'm1', body: 'rename it', state: 'working' }),
        undefined,
        T0,
      ),
    ).toEqual({ kind: 'working' });
    const answered = thread('a', [
      ['m1', 'User', 'rename it'],
      ['m2', 'Claude', 'done'],
    ]);
    expect(
      viewThread(
        answered,
        status({ lastMessageId: 'm1', body: 'rename it', state: 'replied' }),
        undefined,
        T0,
      ),
    ).toEqual({ kind: 'replied' });
  });

  it('flags an edit after sending', () => {
    expect(viewThread(t, status({ lastMessageId: 'm1', body: 'old' }), undefined, T0)).toEqual({
      kind: 'unsent',
      note: 'edited',
    });
  });

  it('is unsent again after a new User message', () => {
    const next = thread('a', [
      ['m1', 'User', 'rename it'],
      ['m2', 'Claude', 'done'],
      ['m3', 'User', 'also the test'],
    ]);
    const s = status({ lastMessageId: 'm1', body: 'rename it', state: 'replied' });
    expect(viewThread(next, s, undefined, T0)).toEqual({ kind: 'unsent', note: null });
  });
});
