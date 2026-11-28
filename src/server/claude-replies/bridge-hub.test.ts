import type { Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelEventPayload } from '../../types/claudeReplies.js';

import { ACK_TIMEOUT_MS, createBridgeHub, PING_INTERVAL_MS, type BridgeHub } from './bridge-hub.js';

interface FakeRes {
  res: Response;
  events: Array<{ event: string; data: unknown }>;
  kill(): void;
  ended(): boolean;
}

function fakeRes(): FakeRes {
  const events: Array<{ event: string; data: unknown }> = [];
  const state = { ended: false, destroyed: false };
  const res = {
    get writableEnded() {
      return state.ended;
    },
    get destroyed() {
      return state.destroyed;
    },
    write(chunk: string) {
      const match = /^event: (\w+)\ndata: (.*)\n\n$/s.exec(chunk);
      if (match?.[1] && match[2]) events.push({ event: match[1], data: JSON.parse(match[2]) });
      return true;
    },
    end() {
      state.ended = true;
    },
  };
  return {
    res: res as unknown as Response,
    events,
    kill: () => {
      state.destroyed = true;
    },
    ended: () => state.ended,
  };
}

const payload = (requestId: string): ChannelEventPayload => ({
  requestId,
  threadIds: ['t1'],
  content: 'hi',
  meta: {
    request_id: requestId,
    thread_ids: 't1',
    kind: 'batch',
    port: '4966',
    base: 'a',
    target: '.',
    count: '1',
  },
});

const hello = { port: 4966, repoRoot: '/repo' };

describe('bridge hub', () => {
  let hub: BridgeHub;
  const onChange = vi.fn();
  const onAllGone = vi.fn();
  const onAckTimeout = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    onChange.mockReset();
    onAllGone.mockReset();
    onAckTimeout.mockReset();
    hub = createBridgeHub({ onChange, onAllGone, onAckTimeout });
  });

  afterEach(() => {
    hub.close();
    vi.useRealTimers();
  });

  it('writes hello and makes the newest client active, the older one standby', () => {
    const a = fakeRes();
    const b = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    expect(a.events).toEqual([{ event: 'hello', data: { ...hello, active: true } }]);
    hub.add(b.res, { id: 'b', kind: 'mcp', label: 'B' }, hello);
    expect(a.events.at(-1)).toEqual({ event: 'active', data: { active: false } });
    expect(hub.bridges().map((x) => [x.id, x.active])).toEqual([
      ['b', true],
      ['a', false],
    ]);
    expect(hub.connected()).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('dispatches to the active client only', () => {
    const a = fakeRes();
    const b = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    hub.add(b.res, { id: 'b', kind: 'mcp', label: 'B' }, hello);
    expect(hub.dispatch(payload('r1'))).toBe('b');
    expect(b.events.at(-1)?.event).toBe('channel');
    expect(a.events.some((e) => e.event === 'channel')).toBe(false);
  });

  it('hands over to the next newest when the active one leaves', () => {
    const a = fakeRes();
    const b = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    const removeB = hub.add(b.res, { id: 'b', kind: 'mcp', label: 'B' }, hello);
    removeB();
    expect(a.events.at(-1)).toEqual({ event: 'active', data: { active: true } });
    expect(hub.dispatch(payload('r1'))).toBe('a');
    expect(onAllGone).not.toHaveBeenCalled();
  });

  it('tries the next client once when the active stream is dead', () => {
    const a = fakeRes();
    const b = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    hub.add(b.res, { id: 'b', kind: 'mcp', label: 'B' }, hello);
    b.kill();
    expect(hub.dispatch(payload('r1'))).toBe('a');
    a.kill();
    expect(hub.dispatch(payload('r2'))).toBeNull();
    expect(onAllGone).toHaveBeenCalledTimes(1);
  });

  it('returns null with no client (no queue)', () => {
    expect(hub.dispatch(payload('r1'))).toBeNull();
    expect(hub.connected()).toBe(false);
  });

  it('drops the client and reports an ack timeout after 5 s', () => {
    const a = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    hub.dispatch(payload('r1'));
    hub.dispatch(payload('r2'));
    expect(hub.ack('r2')).toBe(true);
    expect(hub.ack('r2')).toBe(false);
    vi.advanceTimersByTime(ACK_TIMEOUT_MS + 1);
    expect(onAckTimeout).toHaveBeenCalledWith('r1');
    expect(onAckTimeout).toHaveBeenCalledTimes(1);
    expect(a.ended()).toBe(true);
    expect(hub.connected()).toBe(false);
    expect(onAllGone).toHaveBeenCalledTimes(1);
  });

  it('calls onAllGone at once for mcp clients', () => {
    const a = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello)();
    expect(onAllGone).toHaveBeenCalledTimes(1);
    expect(hub.connected()).toBe(false);
  });

  it('keeps a wait client connected for a 10 s grace period', () => {
    const a = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'wait', label: 'A' }, hello)();
    expect(hub.connected()).toBe(true);
    vi.advanceTimersByTime(9_000);
    expect(onAllGone).not.toHaveBeenCalled();
    // The next wait connects in time: no bridgeGone.
    const b = fakeRes();
    hub.add(b.res, { id: 'b', kind: 'wait', label: 'B' }, hello)();
    vi.advanceTimersByTime(9_000);
    expect(onAllGone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(onAllGone).toHaveBeenCalledTimes(1);
    expect(hub.connected()).toBe(false);
  });

  it('pings every 15 s and drops dead clients', () => {
    const a = fakeRes();
    const b = fakeRes();
    hub.add(a.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    hub.add(b.res, { id: 'b', kind: 'mcp', label: 'B' }, hello);
    b.kill();
    vi.advanceTimersByTime(PING_INTERVAL_MS);
    expect(a.events.some((e) => e.event === 'ping')).toBe(true);
    expect(a.events.at(-1)).toEqual({ event: 'active', data: { active: true } });
    expect(hub.bridges().map((x) => x.id)).toEqual(['a']);
  });

  it('replaces a reconnecting bridge with the same id', () => {
    const first = fakeRes();
    const second = fakeRes();
    hub.add(first.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    hub.add(second.res, { id: 'a', kind: 'mcp', label: 'A' }, hello);
    expect(first.ended()).toBe(true);
    expect(hub.bridges()).toHaveLength(1);
    expect(onAllGone).not.toHaveBeenCalled();
  });
});
