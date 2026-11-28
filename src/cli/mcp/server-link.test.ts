import type { Server } from 'node:http';

import express, { type Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { closeServer, listenEphemeral } from '../../server/claude-replies/test-http.js';
import type { ChannelEventPayload, RegistryEntry } from '../../types/claudeReplies.js';

import {
  createServerLink,
  LinkRequestError,
  type FetchLike,
  type ServerLink,
} from './server-link.js';

// happy-dom replaces the global fetch; the bridge runs on Node's (undici).
const { fetch: nodeFetch } = await import('undici');
const fetchImpl = nodeFetch as unknown as FetchLike;

const TOKEN = 'c'.repeat(64);

function payload(requestId: string, threadIds: string[]): ChannelEventPayload {
  return {
    requestId,
    threadIds,
    content: `event ${requestId}`,
    meta: {
      request_id: requestId,
      thread_ids: threadIds.join(','),
      kind: 'batch',
      port: '0',
      base: 'HEAD',
      target: '.',
      count: String(threadIds.length),
    },
  };
}

async function fakeDifit(opts: { streamStatus?: number } = {}) {
  const app = express();
  app.use(express.json());
  const state = {
    streams: [] as Response[],
    headers: [] as Record<string, string | string[] | undefined>[],
    acks: [] as string[],
    connections: 0,
    restStatus: 200,
  };
  const authorized = (req: express.Request) => req.get('authorization') === `Bearer ${TOKEN}`;
  app.get('/api/claude/bridge/stream', (req, res) => {
    state.headers.push(req.headers);
    if (!authorized(req) || opts.streamStatus) {
      res.status(opts.streamStatus ?? 401).json({ error: 'bad token' });
      return;
    }
    state.connections++;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(
      `event: hello\ndata: ${JSON.stringify({ port: 1, repoRoot: '/r', active: true })}\n\n`,
    );
    state.streams.push(res);
  });
  app.post('/api/claude/ack', (req, res) => {
    state.acks.push((req.body as { request_id: string }).request_id);
    res.json({ ok: true });
  });
  app.post('/api/claude/claim', (req, res) => {
    if (state.restStatus !== 200) {
      res.status(state.restStatus).json({ error: `status ${state.restStatus}` });
      return;
    }
    res.json({ claimed: (req.body as { thread_ids: string[] }).thread_ids, unknown: [] });
  });
  app.post('/api/claude/threads/:id/replies', (req, res) => {
    res
      .status(404)
      .json({ error: `thread ${req.params.id} was not found (it may have been resolved)` });
  });
  const { server, port } = await listenEphemeral(app);
  const entry: RegistryEntry = {
    version: 1,
    port,
    address: '127.0.0.1',
    pid: process.pid,
    repoRoot: '/r',
    worktreeId: null,
    bridgeToken: TOKEN,
    startedAt: '2026-11-29T10:00:00.000Z',
    difitVersion: 'test',
  };
  const send = (p: ChannelEventPayload, index = -1) =>
    state.streams.at(index)?.write(`event: channel\ndata: ${JSON.stringify(p)}\n\n`);
  return { server, port, entry, state, send };
}

describe('createServerLink', () => {
  const servers: Server[] = [];
  const links: ServerLink[] = [];

  afterEach(async () => {
    for (const link of links.splice(0)) link.close();
    for (const server of servers.splice(0)) await closeServer(server);
  });

  const start = (
    entry: RegistryEntry,
    overrides: Partial<Parameters<typeof createServerLink>[0]> = {},
  ) => {
    const link = createServerLink({
      entry,
      bridge: { id: 'bridge1', kind: 'mcp', label: '~/proj · abcd1234' },
      onChannel: async () => {},
      fetch: fetchImpl,
      backoffMs: [10, 20],
      ...overrides,
    });
    links.push(link);
    link.start();
    return link;
  };

  it('opens the stream with the bridge headers and acks each event after handing it on', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const order: string[] = [];
    const link = start(difit.entry, {
      onChannel: async (p) => {
        order.push(`notify ${p.requestId}`);
      },
    });
    await vi.waitFor(() => expect(link.isActive()).toBe(true));
    expect(difit.state.headers[0]).toMatchObject({
      authorization: `Bearer ${TOKEN}`,
      'x-difit-bridge-id': 'bridge1',
      'x-difit-bridge-kind': 'mcp',
      'x-difit-bridge-label': '~/proj · abcd1234',
    });

    difit.send(payload('r1-1', ['t1', 't2']));
    difit.send(payload('r2-1', ['t3']));
    await vi.waitFor(() => expect(difit.state.acks).toEqual(['r1-1', 'r2-1']));
    expect(order).toEqual(['notify r1-1', 'notify r2-1']);
  });

  it('does not ack an event that could not be handed on', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const onChannel = vi.fn(async () => {
      throw new Error('stdout closed');
    });
    const link = start(difit.entry, { onChannel });
    await vi.waitFor(() => expect(link.isConnected()).toBe(true));
    difit.send(payload('r1-1', ['t1']));
    await vi.waitFor(() => expect(onChannel).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(difit.state.acks).toEqual([]);
  });

  it('follows active / standby hand-over events', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const link = start(difit.entry);
    await vi.waitFor(() => expect(link.isActive()).toBe(true));
    difit.state.streams[0]?.write(`event: active\ndata: {"active":false}\n\n`);
    await vi.waitFor(() => expect(link.isActive()).toBe(false));
    expect(link.isConnected()).toBe(true);
  });

  it('reconnects with backoff after the server ends the stream', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const link = start(difit.entry);
    await vi.waitFor(() => expect(difit.state.connections).toBe(1));
    difit.state.streams[0]?.end();
    await vi.waitFor(() => expect(difit.state.connections).toBe(2));
    await vi.waitFor(() => expect(link.isActive()).toBe(true));
    difit.send(payload('r9-1', ['t9']));
    await vi.waitFor(() => expect(difit.state.acks).toEqual(['r9-1']));
  });

  it('reconnects after an idle stream (no pings)', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    start(difit.entry, { idleTimeoutMs: 50 });
    await vi.waitFor(() => expect(difit.state.connections).toBeGreaterThanOrEqual(2));
  });

  it('gives up for good when the stream refuses the token', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const onDead = vi.fn();
    const link = start({ ...difit.entry, bridgeToken: 'wrong' }, { onDead });
    await vi.waitFor(() => expect(onDead).toHaveBeenCalledTimes(1));
    expect(link.isClosed()).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(difit.state.headers).toHaveLength(1);
  });

  it('keeps retrying other stream errors', async () => {
    const difit = await fakeDifit({ streamStatus: 500 });
    servers.push(difit.server);
    const onDead = vi.fn();
    const link = start(difit.entry, { onDead });
    await vi.waitFor(() => expect(difit.state.headers.length).toBeGreaterThanOrEqual(3));
    expect(onDead).not.toHaveBeenCalled();
    expect(link.isClosed()).toBe(false);
  });

  it('serves two servers at once', async () => {
    const a = await fakeDifit();
    const b = await fakeDifit();
    servers.push(a.server, b.server);
    const seen: string[] = [];
    const onChannel = async (p: ChannelEventPayload, link: ServerLink) => {
      seen.push(`${p.requestId}@${link.entry.port}`);
    };
    const linkA = start(a.entry, { onChannel });
    const linkB = start(b.entry, { onChannel });
    await vi.waitFor(() => expect(linkA.isActive() && linkB.isActive()).toBe(true));
    a.send(payload('ra-1', ['ta']));
    b.send(payload('rb-1', ['tb']));
    await vi.waitFor(() =>
      expect(seen.sort()).toEqual([`ra-1@${a.port}`, `rb-1@${b.port}`].sort()),
    );
    expect(a.state.acks).toEqual(['ra-1']);
    expect(b.state.acks).toEqual(['rb-1']);
  });

  it('turns REST failures into LinkRequestError with the server message', async () => {
    const difit = await fakeDifit();
    servers.push(difit.server);
    const onDead = vi.fn();
    const link = createServerLink({
      entry: difit.entry,
      bridge: { id: 'b', kind: 'mcp', label: 'x' },
      onChannel: async () => {},
      onDead,
      fetch: fetchImpl,
    });
    links.push(link);
    expect(await link.claim(['t1'])).toEqual({ claimed: ['t1'], unknown: [] });

    const notFound = await link.reply('t1', 'hi', false).catch((e: unknown) => e);
    expect(notFound).toBeInstanceOf(LinkRequestError);
    expect(notFound).toMatchObject({
      status: 404,
      message: expect.stringContaining('may have been resolved'),
    });

    difit.state.restStatus = 401;
    await expect(link.claim(['t1'])).rejects.toMatchObject({ status: 401 });
    expect(onDead).toHaveBeenCalledTimes(1);
    expect(link.isClosed()).toBe(true);
  });

  it('reports an unreachable server with status 0', async () => {
    const difit = await fakeDifit();
    await closeServer(difit.server);
    const link = createServerLink({
      entry: difit.entry,
      bridge: { id: 'b', kind: 'mcp', label: 'x' },
      onChannel: async () => {},
      fetch: fetchImpl,
    });
    links.push(link);
    await expect(link.claim(['t1'])).rejects.toMatchObject({
      status: 0,
      message: expect.stringContaining('not reachable'),
    });
  });
});
