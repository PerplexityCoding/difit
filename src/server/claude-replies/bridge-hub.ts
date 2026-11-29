/**
 * difit fork (claude replies): the bridge clients connected to
 * `GET /api/claude/bridge/stream`. The newest is active and receives events;
 * the others are standby and take over, newest first. There is no queue.
 */
import type { Response } from 'express';

import type {
  BridgeHelloPayload,
  ChannelEventPayload,
  ClaudeBridgeInfo,
  ClaudeBridgeKind,
} from '../../types/claudeReplies.js';

export const PING_INTERVAL_MS = 15_000;
export const ACK_TIMEOUT_MS = 5_000;
/** How long a disconnected client still counts as connected, per kind. */
const GRACE_MS: Record<ClaudeBridgeKind, number> = { mcp: 0, wait: 10_000 };

interface Client {
  info: Omit<ClaudeBridgeInfo, 'active'>;
  res: Response;
}

export interface BridgeHub {
  /** Registers a stream; writes `hello`. Returns the function that removes it. */
  add(
    res: Response,
    info: { id: string; kind: ClaudeBridgeKind; label: string },
    hello: Omit<BridgeHelloPayload, 'active'>,
  ): () => void;
  /** Writes a `channel` event to the active client and starts its ack timer; null when none. */
  dispatch(payload: ChannelEventPayload): string | null;
  ack(requestId: string): boolean;
  connected(): boolean;
  bridges(): ClaudeBridgeInfo[];
  close(): void;
}

export function createBridgeHub(opts: {
  /** Connection state or the active client changed. */
  onChange: () => void;
  /** The last client is gone and its grace period is over. */
  onAllGone: () => void;
  /** No ack within ACK_TIMEOUT_MS; the client has been dropped. */
  onAckTimeout: (requestId: string) => void;
  now?: () => number;
}): BridgeHub {
  const now = opts.now ?? Date.now;
  /** Connection order: the last one is the newest, and active. */
  let clients: Client[] = [];
  const ackTimers = new Map<string, { timer: NodeJS.Timeout; clientId: string }>();
  let graceTimer: NodeJS.Timeout | null = null;
  let pingTimer: NodeJS.Timeout | null = null;

  const active = (): Client | undefined => clients.at(-1);

  const write = (client: Client, event: string, data: unknown): boolean => {
    const { res } = client;
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      return true;
    } catch {
      return false;
    }
  };

  const ensurePing = () => {
    if (pingTimer || clients.length === 0) return;
    pingTimer = setInterval(() => {
      for (const client of [...clients]) {
        if (!write(client, 'ping', { t: now() })) remove(client.info.id);
      }
    }, PING_INTERVAL_MS);
    pingTimer.unref();
  };

  const stopPingIfIdle = () => {
    if (clients.length === 0 && pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
  };

  const remove = (id: string, end = false) => {
    const index = clients.findIndex((c) => c.info.id === id);
    if (index < 0) return;
    const [client] = clients.splice(index, 1);
    if (!client) return;
    if (end && !client.res.writableEnded) client.res.end();
    const wasActive = index === clients.length; // it was the last element
    if (wasActive) {
      const next = active();
      if (next) write(next, 'active', { active: true });
    }
    stopPingIfIdle();
    if (clients.length === 0) {
      const grace = GRACE_MS[client.info.kind];
      if (grace > 0) {
        graceTimer = setTimeout(() => {
          graceTimer = null;
          if (clients.length === 0) {
            opts.onAllGone();
            opts.onChange();
          }
        }, grace);
        graceTimer.unref();
      } else {
        opts.onAllGone();
      }
    }
    opts.onChange();
  };

  return {
    add(res, info, hello) {
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      // A reconnecting bridge replaces its own previous stream (no hand-over, no bridgeGone).
      const stale = clients.find((c) => c.info.id === info.id);
      if (stale) {
        clients = clients.filter((c) => c !== stale);
        if (!stale.res.writableEnded) stale.res.end();
      }
      const previous = active();
      const client: Client = {
        info: { ...info, connectedAt: new Date(now()).toISOString(), channelRegistered: null },
        res,
      };
      clients.push(client);
      if (previous) write(previous, 'active', { active: false });
      write(client, 'hello', { ...hello, active: true } satisfies BridgeHelloPayload);
      ensurePing();
      opts.onChange();
      return () => remove(info.id);
    },

    dispatch(payload) {
      // A dead active client is dropped and the next one tried, once.
      for (let attempt = 0; attempt < 2; attempt++) {
        const client = active();
        if (!client) return null;
        if (write(client, 'channel', payload)) {
          const clientId = client.info.id;
          const timer = setTimeout(() => {
            ackTimers.delete(payload.requestId);
            remove(clientId, true);
            opts.onAckTimeout(payload.requestId);
          }, ACK_TIMEOUT_MS);
          timer.unref();
          ackTimers.set(payload.requestId, { timer, clientId });
          return clientId;
        }
        remove(client.info.id);
      }
      return null;
    },

    ack(requestId) {
      const pending = ackTimers.get(requestId);
      if (!pending) return false;
      clearTimeout(pending.timer);
      ackTimers.delete(requestId);
      return true;
    },

    connected() {
      return clients.length > 0 || graceTimer !== null;
    },

    bridges() {
      const last = clients.length - 1;
      return clients.map((c, index) => ({ ...c.info, active: index === last })).reverse();
    },

    close() {
      for (const { timer } of ackTimers.values()) clearTimeout(timer);
      ackTimers.clear();
      if (graceTimer) clearTimeout(graceTimer);
      graceTimer = null;
      for (const client of clients) if (!client.res.writableEnded) client.res.end();
      clients = [];
      stopPingIfIdle();
    },
  };
}
