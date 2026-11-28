import type { Server } from 'node:http';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChannelEventPayload,
  ClaudeSendResponse,
  ClaudeSessionResponse,
  ClaudeStateResponse,
  CommentSummary,
  GetDiffOutput,
  ReplyOutput,
} from '../../types/claudeReplies.js';
import type { DiffCommentThread, DiffResponse, DiffSelection } from '../../types/diff.js';
import type { SnapshotInfo } from '../../types/localHistory.js';
import type { WatchEvent } from '../../types/watch.js';
import { mergeCommentThreads } from '../../utils/commentImports.js';
import { getDiffSelectionKey } from '../../utils/diffSelection.js';
import type { TakeSnapshotOutcome } from '../local-history/routes.js';

import { checkHealth } from './registry.js';
import { registerClaudeReplies, type ClaudeReplies } from './routes.js';
import { parseDiffSelectionKey } from './selection-key.js';
import { closeServer, listenEphemeral, openSse, rawRequest, type SseClient } from './test-http.js';

const SELECTION: DiffSelection = { baseCommitish: 'a1b2c3d', targetCommitish: '.' };

function thread(id: string, messages: Array<[string, string, string]>): DiffCommentThread {
  return {
    id,
    filePath: 'src/a.ts',
    createdAt: '2026-11-29T10:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
    position: { side: 'new', line: 2 },
    codeSnapshot: { content: 'const b = 2;' },
    messages: messages.map(([mid, author, body]) => ({
      id: mid,
      author,
      body,
      createdAt: '2026-11-29T10:00:00.000Z',
      updatedAt: '2026-11-29T10:00:00.000Z',
    })),
  };
}

const DIFF: DiffResponse = {
  commit: 'x',
  files: [
    {
      path: 'src/a.ts',
      status: 'modified',
      additions: 1,
      deletions: 1,
      chunks: [
        {
          header: '@@ -1,3 +1,3 @@',
          oldStart: 1,
          oldLines: 3,
          newStart: 1,
          newLines: 3,
          lines: [
            { type: 'normal', content: 'const a = 1;', oldLineNumber: 1, newLineNumber: 1 },
            { type: 'delete', content: 'const b = 1;', oldLineNumber: 2 },
            { type: 'add', content: 'const b = 2;', newLineNumber: 2 },
            { type: 'normal', content: 'const c = 3;', oldLineNumber: 3, newLineNumber: 3 },
          ],
        },
      ],
    },
  ],
};

function snapshotInfo(seq: number, sha: string): SnapshotInfo {
  return {
    ref: `refs/difit/wip/main/${'e'.repeat(40)}/${String(seq).padStart(4, '0')}`,
    sha: sha.padEnd(40, '0'),
    shortSha: sha.slice(0, 7),
    treeSha: 't'.repeat(40),
    baseHeadSha: 'e07c1f2'.padEnd(40, '0'),
    worktreeId: 'main',
    seq,
    label: null,
    trigger: 'reply',
    sessionId: null,
    createdAt: '2026-11-29T10:00:00.000Z',
    skippedFiles: 0,
  };
}

function createFakeComments() {
  const sessions = new Map<string, DiffCommentThread[]>();
  const all = () =>
    [...sessions.entries()].flatMap(([key, threads]) => {
      const selection = parseDiffSelectionKey(key);
      return selection ? threads.map((t) => ({ selection, thread: t })) : [];
    });
  return {
    sessions,
    accessor: {
      findThread: (id: string) => all().find((e) => e.thread.id === id) ?? null,
      listThreads: all,
      appendMessage(id: string, message: DiffCommentThread['messages'][number]) {
        for (const [key, threads] of sessions) {
          const index = threads.findIndex((t) => t.id === id);
          const target = threads[index];
          if (target) {
            const next = [...threads];
            next[index] = { ...target, messages: [...target.messages, message] };
            sessions.set(key, next);
            return true;
          }
        }
        return false;
      },
      mergeThreads(selection: DiffSelection, threads: DiffCommentThread[]) {
        const key = getDiffSelectionKey(selection);
        const merged = mergeCommentThreads(sessions.get(key) ?? [], threads).threads;
        sessions.set(key, merged);
        return merged;
      },
      getDiff: vi.fn(async () => DIFF),
    },
  };
}

describe('registerClaudeReplies', () => {
  let server: Server | undefined;
  let port = 0;
  let claude: ClaudeReplies;
  let comments: ReturnType<typeof createFakeComments>;
  let broadcasts: WatchEvent[];
  let takeSnapshot: ReturnType<
    typeof vi.fn<(...args: unknown[]) => Promise<TakeSnapshotOutcome | null>>
  >;
  let streams: SseClient[];
  let token = '';

  const setup = async (opts: { stdinMode?: boolean; host?: string; start?: boolean } = {}) => {
    const app = express();
    app.use(express.json());
    comments = createFakeComments();
    broadcasts = [];
    takeSnapshot = vi.fn(async () => null);
    claude = registerClaudeReplies({
      app,
      comments: comments.accessor,
      localHistory: {
        promptContext: () => undefined,
        takeSnapshot: takeSnapshot as never,
      },
      broadcast: (event) => broadcasts.push(event),
      repositoryPath: '/repo',
      stdinMode: opts.stdinMode ?? false,
      registry: false,
      tokens: { browser: 'b'.repeat(64), bridge: BRIDGE_TOKEN },
      onWarning: () => {},
    });
    ({ server, port } = await listenEphemeral(app));
    if (opts.start !== false) {
      await claude.start({ port, address: '127.0.0.1', host: opts.host });
      const session = await rawRequest({ port, path: '/api/claude/session' });
      token = session.json<ClaudeSessionResponse>().browserToken;
    }
  };

  const BRIDGE_TOKEN = 'c'.repeat(64);
  const bridgeToken = () => BRIDGE_TOKEN;

  const browser = (method: string, path: string, body?: unknown) =>
    rawRequest({
      port,
      method,
      path,
      headers: {
        'x-difit-token': token,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const bridge = (method: string, path: string, body?: unknown) =>
    rawRequest({
      port,
      method,
      path,
      headers: {
        authorization: `Bearer ${bridgeToken()}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  const connectBridge = async (id = 'bridge1', kind = 'mcp') => {
    const stream = await openSse({
      port,
      path: '/api/claude/bridge/stream',
      headers: {
        authorization: `Bearer ${bridgeToken()}`,
        'x-difit-bridge-id': id,
        'x-difit-bridge-kind': kind,
        'x-difit-bridge-label': '~/repo · 1a2b3c4d',
      },
    });
    streams.push(stream);
    await stream.next('hello');
    return stream;
  };

  const send = (threads: DiffCommentThread[], extra: Record<string, unknown> = {}) =>
    browser('POST', '/api/claude/send', { selection: SELECTION, threads, kind: 'batch', ...extra });

  const state = async () => (await browser('GET', '/api/claude/state')).json<ClaudeStateResponse>();

  beforeEach(() => {
    streams = [];
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const s of streams) s.close();
    await claude.stop();
    await closeServer(server);
    server = undefined;
  });

  const q = thread('t1', [['m1', 'User', 'Rename b to beta.']]);
  const q2 = thread('t2', [['m2', 'User', 'Why 2?']]);
  const answered = thread('t3', [
    ['m3', 'User', 'Is this safe?'],
    ['m4', 'Claude', 'Yes.'],
  ]);

  describe('lifecycle', () => {
    it('answers 503 before start', async () => {
      await setup({ start: false });
      expect((await rawRequest({ port, path: '/api/claude/session' })).status).toBe(503);
    });

    it('is off on a non-loopback bind', async () => {
      await setup({ host: '0.0.0.0' });
      const session = await rawRequest({ port, path: '/api/claude/session' });
      expect(session.json<ClaudeSessionResponse>()).toMatchObject({
        browserToken: '',
        connection: { enabled: false, connected: false },
      });
      expect((await rawRequest({ port, path: '/api/claude/state' })).status).toBe(404);
    });

    it('serves a session with a token and the launch command, without CORS headers', async () => {
      await setup();
      const session = await rawRequest({ port, path: '/api/claude/session' });
      expect(session.headers['access-control-allow-origin']).toBeUndefined();
      expect(session.json<ClaudeSessionResponse>()).toMatchObject({
        connection: {
          enabled: true,
          connected: false,
          bridges: [],
          launchCommand: 'claude --dangerously-load-development-channels server:difit',
        },
      });
      expect(token).toBe('b'.repeat(64));
    });
  });

  describe('enabled', () => {
    beforeEach(async () => {
      await setup();
    });

    it('rejects a send with 409 when no bridge is connected', async () => {
      const res = await send([q]);
      expect(res.status).toBe(409);
      expect(comments.sessions.size).toBe(0);
    });

    it('rejects bridge routes without the bridge token', async () => {
      const res = await rawRequest({
        port,
        method: 'POST',
        path: '/api/claude/claim',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{"thread_ids":["t1"]}',
      });
      expect(res.status).toBe(401);
    });

    it('runs the full send → stream → ack → claim → reply cycle', async () => {
      const stream = await connectBridge();
      expect((await state()).connection).toMatchObject({
        connected: true,
        bridges: [{ id: 'bridge1', kind: 'mcp', label: '~/repo · 1a2b3c4d', active: true }],
      });

      const res = await send([q, q2, answered]);
      expect(res.status).toBe(200);
      const sent = res.json<ClaudeSendResponse>();
      expect(sent.sent).toEqual(['t1', 't2']);
      expect(sent.skipped).toEqual([]);
      expect(sent.requestIds).toHaveLength(1);

      const event = (await stream.next('channel')) as ChannelEventPayload;
      expect(event.meta).toMatchObject({
        request_id: sent.requestIds[0],
        thread_ids: 't1,t2',
        kind: 'batch',
        port: String(port),
        base: 'a1b2c3d',
        target: '.',
        count: '2',
      });
      expect(event.content).toContain('▶ NEW Rename b to beta.');
      expect(event.content).toContain('<diff>\n@@ -1,3 +1,3 @@');
      expect(broadcasts.some((b) => b.type === 'claudeChanged')).toBe(true);
      // The prompt snapshot only happens where automatic snapshots are on.
      expect(takeSnapshot).toHaveBeenCalledWith({
        trigger: 'prompt',
        label: '💬 review: 2 comments',
        onlyIfEnabled: true,
      });

      let s = await state();
      expect(s.threads.t1).toMatchObject({ state: 'sent', stalled: false });

      expect(
        (await bridge('POST', '/api/claude/ack', { request_id: sent.requestIds[0] })).json(),
      ).toEqual({ ok: true });
      const claim = await bridge('POST', '/api/claude/claim', { thread_ids: ['t1', 't2', 'zz'] });
      expect(claim.json()).toEqual({ claimed: ['t1', 't2'], unknown: ['zz'] });
      expect((await state()).threads.t2?.state).toBe('working');

      takeSnapshot.mockResolvedValueOnce({
        result: {
          status: 'created',
          snapshot: snapshotInfo(5, 'a1b2c3d'),
          pruned: 0,
          skippedPaths: [],
        },
        latest: snapshotInfo(5, 'a1b2c3d'),
        previous: snapshotInfo(4, '9f8e7d6'),
        headSha: 'e07c1f2'.padEnd(40, '0'),
      });
      const reply = await bridge('POST', '/api/claude/threads/t1/replies', {
        body: 'Renamed b to beta.',
        snapshot: true,
      });
      expect(reply.status).toBe(201);
      expect(reply.json<ReplyOutput>()).toMatchObject({
        snapshot: { seq: 5, short_sha: 'a1b2c3d' },
        snapshot_status: 'created',
      });
      expect(takeSnapshot).toHaveBeenLastCalledWith({
        trigger: 'reply',
        label: '💬 Rename b to beta.',
      });
      const stored = comments.accessor.findThread('t1')?.thread.messages.at(-1);
      expect(stored).toMatchObject({
        author: 'Claude',
        body: 'Renamed b to beta.\n\ndifit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6',
      });
      s = await state();
      expect(s.threads.t1?.state).toBe('replied');

      // The reply route never dispatches.
      await new Promise((r) => setTimeout(r, 50));
      expect(stream.events.filter((e) => e.event === 'channel')).toHaveLength(1);
    });

    it('skips a second send of the same message as in-flight', async () => {
      const stream = await connectBridge();
      await send([q]);
      await stream.next('channel');
      const again = (await send([q])).json<ClaudeSendResponse>();
      expect(again).toEqual({
        requestIds: [],
        sent: [],
        skipped: [{ threadId: 't1', reason: 'in-flight' }],
      });
      await new Promise((r) => setTimeout(r, 50));
      expect(stream.events.filter((e) => e.event === 'channel')).toHaveLength(1);
    });

    it('merges the client threads into the session before building the event', async () => {
      await connectBridge();
      comments.accessor.mergeThreads(SELECTION, [q]);
      const local = thread('t1', [
        ['m1', 'User', 'Rename b to beta.'],
        ['m9', 'User', 'And the test.'],
      ]);
      const res = (await send([local])).json<ClaudeSendResponse>();
      expect(res.sent).toEqual(['t1']);
      expect(comments.accessor.findThread('t1')?.thread.messages.map((m) => m.id)).toEqual([
        'm1',
        'm9',
      ]);
    });

    it('applies the follow-up rules', async () => {
      const stream = await connectBridge();
      const noClaude = await browser('POST', '/api/claude/send', {
        selection: SELECTION,
        threads: [q],
        kind: 'followup',
        threadIds: ['t1'],
      });
      expect(noClaude.status).toBe(400);
      const two = await browser('POST', '/api/claude/send', {
        selection: SELECTION,
        threads: [q, q2],
        kind: 'followup',
        threadIds: ['t1', 't2'],
      });
      expect(two.status).toBe(400);
      const followUp = thread('t3', [
        ['m3', 'User', 'Is this safe?'],
        ['m4', 'Claude', 'Yes.'],
        ['m5', 'User', 'Add a test then.'],
      ]);
      const ok = await browser('POST', '/api/claude/send', {
        selection: SELECTION,
        threads: [followUp],
        kind: 'followup',
        threadIds: ['t3'],
      });
      expect(ok.json<ClaudeSendResponse>().sent).toEqual(['t3']);
      const event = (await stream.next('channel')) as ChannelEventPayload;
      expect(event.meta.kind).toBe('followup');
      expect(event.content).toMatch(/\[Claude \d\d:\d\d\] Yes\./);
      expect(event.content).toContain('▶ NEW Add a test then.');
    });

    it('splits more than 20 threads into several events', async () => {
      const stream = await connectBridge();
      const many = Array.from({ length: 25 }, (_, i) =>
        thread(`t${i}`, [[`m${i}`, 'User', `c ${i}`]]),
      );
      const res = (await send(many)).json<ClaudeSendResponse>();
      expect(res.requestIds).toHaveLength(2);
      expect(res.requestIds[0]?.replace(/-1$/, '')).toBe(res.requestIds[1]?.replace(/-2$/, ''));
      const first = (await stream.next('channel')) as ChannelEventPayload;
      const second = (await stream.next('channel')) as ChannelEventPayload;
      expect([first.meta.count, second.meta.count]).toEqual(['20', '5']);
      expect(second.content.split('\n')[0]).toContain('(part 2 of 2)');
    });

    it('drops sent and working threads with a note when the bridge disconnects', async () => {
      const stream = await connectBridge();
      await send([q, q2]);
      await stream.next('channel');
      await bridge('POST', '/api/claude/claim', { thread_ids: ['t2'] });
      stream.close();
      await vi.waitFor(async () => expect((await state()).connection.connected).toBe(false));
      const s = await state();
      expect(s.threads).toEqual({});
      expect(s.notes).toEqual({ t1: 'disconnected', t2: 'disconnected' });
    });

    it('gives events to the newest bridge and hands over to the older one', async () => {
      const older = await connectBridge('older');
      const newer = await connectBridge('newer');
      await send([q]);
      await newer.next('channel');
      newer.close();
      await vi.waitFor(async () =>
        expect((await state()).connection.bridges.map((x) => [x.id, x.active])).toEqual([
          ['older', true],
        ]),
      );
      expect(older.events.filter((e) => e.event === 'active').map((e) => e.data)).toEqual([
        { active: false },
        { active: true },
      ]);
      await send([q2]);
      expect(((await older.next('channel')) as ChannelEventPayload).threadIds).toEqual(['t2']);
    });

    it('validates replies and reports snapshot outcomes', async () => {
      await connectBridge();
      comments.accessor.mergeThreads(SELECTION, [q, q2, answered]);
      expect((await bridge('POST', '/api/claude/threads/nope/replies', { body: 'x' })).status).toBe(
        404,
      );
      expect((await bridge('POST', '/api/claude/threads/t1/replies', { body: '  ' })).status).toBe(
        400,
      );
      expect(
        (await bridge('POST', '/api/claude/threads/t1/replies', { body: 'x'.repeat(16_001) }))
          .status,
      ).toBe(400);

      // No local history (null) → unavailable, no footer.
      const unavailable = await bridge('POST', '/api/claude/threads/t1/replies', {
        body: 'Done.',
        snapshot: true,
      });
      expect(unavailable.json<ReplyOutput>()).toMatchObject({
        snapshot: null,
        snapshot_status: 'unavailable',
      });
      expect(comments.accessor.findThread('t1')?.thread.messages.at(-1)?.body).toBe('Done.');

      takeSnapshot.mockResolvedValueOnce({
        result: { status: 'skipped', reason: 'unchanged', detail: '#4' },
        latest: snapshotInfo(4, '9f8e7d6'),
        previous: null,
        headSha: null,
      });
      const unchanged = await bridge('POST', '/api/claude/threads/t2/replies', {
        body: 'Because.',
        snapshot: true,
      });
      expect(unchanged.json<ReplyOutput>().snapshot_status).toBe('unchanged');
      expect(comments.accessor.findThread('t2')?.thread.messages.at(-1)?.body).toBe(
        'Because.\n\ndifit: no file changes since #4',
      );

      takeSnapshot.mockRejectedValueOnce(new Error('boom'));
      const failed = await bridge('POST', '/api/claude/threads/t3/replies', {
        body: 'Tried.',
        snapshot: true,
      });
      expect(failed.status).toBe(201);
      expect(failed.json<ReplyOutput>().snapshot_status).toBe('failed');

      const plain = await bridge('POST', '/api/claude/threads/t3/replies', {
        body: 'No snapshot.',
      });
      expect(plain.json<ReplyOutput>().snapshot_status).toBe('not-requested');
    });

    it('lists open and all threads, and serves a thread diff', async () => {
      await connectBridge();
      comments.accessor.mergeThreads(SELECTION, [q, answered]);
      const open = (await bridge('GET', '/api/claude/threads')).json<{
        threads: CommentSummary[];
      }>();
      expect(open.threads.map((t) => t.thread_id)).toEqual(['t1']);
      expect(open.threads[0]).toMatchObject({
        file: 'src/a.ts',
        lines: '2',
        side: 'new',
        state: 'unsent',
        last_author: 'User',
        server: `localhost:${port}`,
      });
      const all = (await bridge('GET', '/api/claude/threads?status=all')).json<{
        threads: CommentSummary[];
      }>();
      expect(all.threads.map((t) => t.thread_id)).toEqual(['t1', 't3']);

      const diff = (
        await bridge('GET', '/api/claude/threads/t1/diff?context=5')
      ).json<GetDiffOutput>();
      expect(diff).toMatchObject({
        file: 'src/a.ts',
        base: 'a1b2c3d',
        target: '.',
        truncated: false,
      });
      expect(diff.hunks).toContain('+const b = 2;');
      expect(comments.accessor.getDiff).toHaveBeenLastCalledWith(SELECTION, 5);
    });

    it('reports health with the pid and the bridges', async () => {
      await connectBridge();
      const health = (await bridge('GET', '/api/claude/health')).json<Record<string, unknown>>();
      expect(health).toMatchObject({ ok: true, pid: process.pid, port, repoRoot: '/repo' });
      expect((health.bridges as unknown[]).length).toBe(1);
    });

    it('passes checkHealth only for the matching pid, root and token', async () => {
      const entry = {
        version: 1 as const,
        port,
        address: '127.0.0.1',
        pid: process.pid,
        repoRoot: '/repo',
        worktreeId: null,
        bridgeToken: BRIDGE_TOKEN,
        startedAt: '2026-11-29T10:00:00.000Z',
        difitVersion: 'test',
      };
      // happy-dom replaces the global fetch; the bridge runs on Node's (undici).
      const { fetch: nodeFetch } = await import('undici');
      vi.stubGlobal('fetch', nodeFetch);
      expect(await checkHealth(entry)).toBe(true);
      expect(await checkHealth({ ...entry, pid: process.pid + 1 })).toBe(false);
      expect(await checkHealth({ ...entry, repoRoot: '/other' })).toBe(false);
      expect(await checkHealth({ ...entry, bridgeToken: 'x'.repeat(64) })).toBe(false);
    });
  });

  it('reports unavailable reply snapshots in stdin mode without calling local history', async () => {
    await setup({ stdinMode: true });
    await connectBridge();
    comments.accessor.mergeThreads(SELECTION, [q]);
    const res = await bridge('POST', '/api/claude/threads/t1/replies', {
      body: 'ok',
      snapshot: true,
    });
    expect(res.json<ReplyOutput>().snapshot_status).toBe('unavailable');
    await send([thread('t9', [['m9', 'User', 'x']])]);
    expect(takeSnapshot).not.toHaveBeenCalled();
  });
});
