/**
 * difit fork (claude replies): the bridge's connection to one difit server
 * (design §7, R7.4, R7.5).
 *
 * In: `GET /api/claude/bridge/stream` (SSE over `fetch`, since Node has no
 * global EventSource), reconnected with a 0.5 → 5 s backoff. Out: REST calls
 * with the bridge token. A 401 means the server restarted with a new token:
 * the link gives up and discovery picks up the new registry entry.
 */
import { entryBaseUrl } from '../../server/claude-replies/registry.js';
import {
  BRIDGE_HEADERS,
  type BridgeHelloPayload,
  type ChannelEventPayload,
  type ClaimOutput,
  type ClaudeBridgeKind,
  type CommentSummary,
  type GetDiffOutput,
  type RegistryEntry,
  type ReplyOutput,
} from '../../types/claudeReplies.js';

import { createSseParser, type SseEvent } from './sse-parser.js';

const BACKOFF_MS = [500, 1_000, 2_000, 4_000, 5_000] as const;
/** A connection that lasted this long resets the backoff. */
const STABLE_MS = 60_000;
/** The server pings every 15 s; silence for this long means the stream is dead. */
const IDLE_TIMEOUT_MS = 45_000;
const REST_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** A REST call that didn't succeed; `status` is 0 for network errors and timeouts. */
export class LinkRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'LinkRequestError';
  }
}

export interface ServerLinkOptions {
  entry: RegistryEntry;
  bridge: { id: string; kind: ClaudeBridgeKind; label: string };
  /** A `channel` event arrived; the link acks it once this resolves. A rejection skips the ack. */
  onChannel: (payload: ChannelEventPayload, link: ServerLink) => Promise<void>;
  /** The server refused the token: the link is closed for good. */
  onDead?: (link: ServerLink) => void;
  log?: (message: string) => void;
  fetch?: FetchLike;
  backoffMs?: readonly number[];
  idleTimeoutMs?: number;
  restTimeoutMs?: number;
  now?: () => number;
}

export interface ServerLink {
  readonly entry: RegistryEntry;
  /** "localhost:4966" */
  readonly server: string;
  /** Whether this bridge is the active client of that server (from `hello` / `active`). */
  isActive(): boolean;
  isConnected(): boolean;
  isClosed(): boolean;
  /** Starts the stream loop (idempotent). */
  start(): void;
  close(): void;
  claim(threadIds: string[]): Promise<ClaimOutput>;
  reply(threadId: string, body: string, snapshot: boolean): Promise<ReplyOutput>;
  threads(status: 'open' | 'all'): Promise<CommentSummary[]>;
  diff(threadId: string, context?: number): Promise<GetDiffOutput>;
  ack(requestId: string): Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isPayload(value: unknown): value is ChannelEventPayload {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.requestId === 'string' &&
    Array.isArray(v.threadIds) &&
    v.threadIds.every((id) => typeof id === 'string') &&
    typeof v.content === 'string' &&
    typeof v.meta === 'object' &&
    v.meta !== null
  );
}

export function createServerLink(opts: ServerLinkOptions): ServerLink {
  const { entry } = opts;
  const log = opts.log ?? (() => {});
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init));
  const backoff = opts.backoffMs ?? BACKOFF_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
  const restTimeoutMs = opts.restTimeoutMs ?? REST_TIMEOUT_MS;
  const now = opts.now ?? Date.now;
  const baseUrl = entryBaseUrl(entry);
  const server = `localhost:${entry.port}`;

  let started = false;
  let closed = false;
  let connected = false;
  let active = false;
  let attempt = 0;
  let controller: AbortController | null = null;
  let retryTimer: NodeJS.Timeout | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  /** Channel events are handed on one at a time, in stream order. */
  let channelQueue: Promise<void> = Promise.resolve();

  const authHeaders = { authorization: `Bearer ${entry.bridgeToken}` };

  const request = async <T>(method: string, path: string, body?: unknown): Promise<T> => {
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...authHeaders,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(restTimeoutMs),
      });
    } catch (error) {
      throw new LinkRequestError(
        `difit server ${server} is not reachable (${errorText(error)})`,
        0,
      );
    }
    const text = await res.text().catch(() => '');
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const message =
        typeof (parsed as { error?: unknown } | null)?.error === 'string'
          ? (parsed as { error: string }).error
          : `HTTP ${res.status}`;
      if (res.status === 401) giveUp();
      throw new LinkRequestError(message, res.status);
    }
    return parsed as T;
  };

  /** The token was refused: close for good and tell the owner once. */
  const giveUp = () => {
    if (closed) return;
    link.close();
    opts.onDead?.(link);
  };

  const clearIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = null;
  };

  const touch = () => {
    clearIdle();
    if (closed) return;
    idleTimer = setTimeout(() => {
      log(`${server}: no data for ${idleTimeoutMs / 1000} s; reconnecting`);
      controller?.abort();
    }, idleTimeoutMs);
    idleTimer.unref();
  };

  const handleChannel = (payload: ChannelEventPayload) => {
    channelQueue = channelQueue.then(async () => {
      try {
        await opts.onChannel(payload, link);
      } catch (error) {
        log(`${server}: event ${payload.requestId} not delivered (${errorText(error)})`);
        return;
      }
      await link
        .ack(payload.requestId)
        .catch((error: unknown) =>
          log(`${server}: ack of ${payload.requestId} failed (${errorText(error)})`),
        );
    });
  };

  const handleEvent = (event: SseEvent) => {
    let data: unknown;
    try {
      data = JSON.parse(event.data);
    } catch {
      log(`${server}: ignoring a ${event.event} event with invalid JSON`);
      return;
    }
    switch (event.event) {
      case 'hello': {
        const hello = data as Partial<BridgeHelloPayload>;
        active = hello.active === true;
        log(`${server}: connected (${active ? 'active' : 'standby'})`);
        break;
      }
      case 'active': {
        const next = (data as { active?: unknown }).active === true;
        if (next !== active) log(`${server}: now ${next ? 'active' : 'standby'}`);
        active = next;
        break;
      }
      case 'channel':
        if (isPayload(data)) handleChannel(data);
        else log(`${server}: ignoring a malformed channel event`);
        break;
      default:
        // `ping` and anything newer: only proof of life.
        break;
    }
  };

  /** One stream connection; resolves when it ends. Returns false when the link must stop. */
  const runStream = async (): Promise<boolean> => {
    controller = new AbortController();
    const res = await doFetch(`${baseUrl}/api/claude/bridge/stream`, {
      headers: {
        ...authHeaders,
        accept: 'text/event-stream',
        [BRIDGE_HEADERS.id]: opts.bridge.id,
        [BRIDGE_HEADERS.kind]: opts.bridge.kind,
        [BRIDGE_HEADERS.label]: opts.bridge.label,
      },
      signal: controller.signal,
    });
    if (res.status === 401) {
      log(`${server}: the bridge token was refused (the server restarted?)`);
      await res.body?.cancel().catch(() => {});
      return false;
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status}`);
    }
    const connectedAt = now();
    connected = true;
    touch();
    const parser = createSseParser(handleEvent);
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        touch();
        parser.push(decoder.decode(value, { stream: true }));
      }
    } finally {
      parser.end();
      connected = false;
      active = false;
      clearIdle();
      if (now() - connectedAt >= STABLE_MS) attempt = 0;
    }
    return true;
  };

  const loop = async () => {
    while (!closed) {
      let keepGoing = true;
      try {
        keepGoing = await runStream();
        if (!closed) log(`${server}: stream ended`);
      } catch (error) {
        if (closed) break;
        log(`${server}: stream error (${errorText(error)})`);
      }
      if (!keepGoing) {
        giveUp();
        break;
      }
      if (closed) break;
      const delay = backoff[Math.min(attempt, backoff.length - 1)] ?? 5_000;
      attempt++;
      await new Promise<void>((resolve) => {
        retryTimer = setTimeout(() => {
          retryTimer = null;
          resolve();
        }, delay);
        retryTimer.unref();
      });
    }
  };

  const link: ServerLink = {
    entry,
    server,
    isActive: () => connected && active,
    isConnected: () => connected,
    isClosed: () => closed,
    start() {
      if (started || closed) return;
      started = true;
      void loop();
    },
    close() {
      if (closed) return;
      closed = true;
      connected = false;
      active = false;
      clearIdle();
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      controller?.abort();
    },
    async claim(threadIds) {
      return request<ClaimOutput>('POST', '/api/claude/claim', { thread_ids: threadIds });
    },
    async reply(threadId, body, snapshot) {
      return request<ReplyOutput>(
        'POST',
        `/api/claude/threads/${encodeURIComponent(threadId)}/replies`,
        { body, snapshot },
      );
    },
    async threads(status) {
      const result = await request<{ threads?: CommentSummary[] }>(
        'GET',
        `/api/claude/threads?status=${status}`,
      );
      return Array.isArray(result?.threads) ? result.threads : [];
    },
    async diff(threadId, context) {
      const query = context === undefined ? '' : `?context=${context}`;
      return request<GetDiffOutput>(
        'GET',
        `/api/claude/threads/${encodeURIComponent(threadId)}/diff${query}`,
      );
    },
    async ack(requestId) {
      await request<{ ok: boolean }>('POST', '/api/claude/ack', { request_id: requestId });
    },
  };
  return link;
}
