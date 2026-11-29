import { describe, expect, it } from 'vitest';

import type { DiffCommentThread } from '../../types/diff.js';

import {
  applyAckTimeout,
  applyBridgeGone,
  applyClaim,
  applyReply,
  applySend,
  EMPTY_THREAD_STATUS,
  selectSendable,
  snapshotState,
  type ThreadStatusState,
} from './thread-status.js';

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

function thread(id: string, messages: Array<[string, string, string]>): DiffCommentThread {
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

const a = thread('a', [['m1', 'User', 'rename it']]);
const b = thread('b', [['m2', 'User', 'why?']]);
const answered = thread('c', [
  ['m3', 'User', 'q'],
  ['m4', 'Claude', 'a'],
]);

function sendAll(state: ThreadStatusState, threads: DiffCommentThread[], requestId = 'r1') {
  const { sendable } = selectSendable(state, threads);
  return applySend(state, requestId, sendable, T0);
}

describe('thread status', () => {
  it('send: records sent for User threads, skips others and bumps the version', () => {
    const { sendable, skipped } = selectSendable(EMPTY_THREAD_STATUS, [a, b, answered]);
    expect(sendable.map((c) => c.thread.id)).toEqual(['a', 'b']);
    expect(skipped).toEqual([{ threadId: 'c', reason: 'not-user' }]);
    const state = applySend(EMPTY_THREAD_STATUS, 'r1', sendable, T0);
    expect(state.version).toBe(1);
    expect(state.statuses.a).toMatchObject({ state: 'sent', requestId: 'r1', lastMessageId: 'm1' });
  });

  it('send twice: the second send of the same message is skipped as in-flight', () => {
    const state = sendAll(EMPTY_THREAD_STATUS, [a]);
    const again = selectSendable(state, [a]);
    expect(again.sendable).toEqual([]);
    expect(again.skipped).toEqual([{ threadId: 'a', reason: 'in-flight' }]);
  });

  it('send after an edit or a new message: sendable again', () => {
    const state = sendAll(EMPTY_THREAD_STATUS, [a]);
    const edited = thread('a', [['m1', 'User', 'rename it to parseHunks']]);
    expect(selectSendable(state, [edited]).sendable).toHaveLength(1);
    const followed = thread('a', [
      ['m1', 'User', 'rename it'],
      ['m9', 'User', 'and the test'],
    ]);
    expect(selectSendable(state, [followed]).sendable).toHaveLength(1);
  });

  it('send clears a previous note', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a]);
    state = applyBridgeGone(state);
    expect(state.notes.a).toBe('disconnected');
    state = sendAll(state, [a], 'r2');
    expect(state.notes.a).toBeUndefined();
  });

  it('claim: sent → working, working stays, others unknown', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a, b]);
    const first = applyClaim(state, ['a'], T0 + 1000);
    expect(first.claimed).toEqual(['a']);
    expect(first.state.version).toBe(state.version + 1);
    state = first.state;
    expect(state.statuses.a?.state).toBe('working');
    const second = applyClaim(state, ['a', 'zzz'], T0 + 2000);
    expect(second).toMatchObject({ claimed: ['a'], unknown: ['zzz'] });
    expect(second.state).toBe(state); // nothing changed, no version bump
  });

  it('late claim of a stalled thread moves it to working and clears the stall', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a]);
    expect(snapshotState(state, T0 + 91_000).threads.a?.stalled).toBe(true);
    expect(snapshotState(state, T0 + 89_000).threads.a?.stalled).toBe(false);
    state = applyClaim(state, ['a'], T0 + 120_000).state;
    expect(snapshotState(state, T0 + 200_000).threads.a).toMatchObject({
      state: 'working',
      stalled: false,
    });
  });

  it('claim of a replied thread is unknown', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a]);
    state = applyReply(state, a, T0);
    expect(applyClaim(state, ['a'], T0).unknown).toEqual(['a']);
  });

  it('reply: any status → replied; without a status a replied status is recorded', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a]);
    state = applyReply(state, a, T0 + 5000);
    expect(state.statuses.a).toMatchObject({ state: 'replied', requestId: 'r1' });
    state = applyReply(state, b, T0 + 6000);
    expect(state.statuses.b).toMatchObject({ state: 'replied', lastMessageId: 'm2' });
    // The replied thread can't be sent again for the same message.
    expect(selectSendable(state, [b]).sendable).toEqual([]);
  });

  it('reply then a new User message: sendable again', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a]);
    state = applyReply(state, a, T0);
    const next = thread('a', [
      ['m1', 'User', 'rename it'],
      ['m5', 'Claude', 'done'],
      ['m6', 'User', 'thanks, also the docs'],
    ]);
    expect(selectSendable(state, [next]).sendable).toHaveLength(1);
  });

  it('ack timeout drops only that request’s sent threads, with a note', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a], 'r1');
    state = sendAll(state, [b], 'r2');
    state = applyAckTimeout(state, 'r1');
    expect(Object.keys(state.statuses)).toEqual(['b']);
    expect(state.notes).toEqual({ a: 'disconnected' });
    expect(applyAckTimeout(state, 'nope')).toBe(state);
  });

  it('bridge gone drops sent and working threads, keeps replied ones', () => {
    let state = sendAll(EMPTY_THREAD_STATUS, [a, b]);
    state = applyClaim(state, ['b'], T0).state;
    state = applyReply(state, answered, T0);
    state = applyBridgeGone(state);
    expect(Object.keys(state.statuses)).toEqual(['c']);
    expect(state.notes).toEqual({ a: 'disconnected', b: 'disconnected' });
    expect(applyBridgeGone(state)).toBe(state);
  });
});
