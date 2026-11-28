import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  ChannelEventPayload,
  ClaudeSendResponse,
  ClaudeSessionResponse,
  RegistryEntry,
  ReplyOutput,
} from '../../types/claudeReplies.js';
import type { DiffCommentThread, DiffSelection } from '../../types/diff.js';
import { createTestRepo, type TestRepo } from '../local-history/test-repo.js';
import { startServer } from '../server.js';

import { registryFile } from './registry.js';
import { openSse, rawRequest, type SseClient } from './test-http.js';

const randomPort = () => 40_000 + Math.floor(Math.random() * 20_000);

function userThread(id: string, body: string): DiffCommentThread {
  return {
    id,
    filePath: 'file1.txt',
    createdAt: '2026-11-29T10:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
    position: { side: 'new', line: 1 },
    codeSnapshot: { content: 'changed 1' },
    messages: [
      {
        id: `${id}-m`,
        author: 'User',
        body,
        createdAt: '2026-11-29T10:00:00.000Z',
        updatedAt: '2026-11-29T10:00:00.000Z',
      },
    ],
  };
}

// Smoke test of the server.ts wiring: registry, real comment sessions, real local history.
describe('startServer with claude replies', () => {
  let repo: TestRepo;
  let server: Server | undefined;
  let configDir: string;
  let streams: SseClient[];
  const previousConfigDir = process.env.DIFIT_CONFIG_DIR;

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
    configDir = await fs.mkdtemp(join(tmpdir(), 'difit-claude-smoke-'));
    process.env.DIFIT_CONFIG_DIR = configDir;
    streams = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    for (const s of streams) s.close();
    vi.restoreAllMocks();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server?.close(resolve));
    }
    server = undefined;
    if (previousConfigDir === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = previousConfigDir;
    await fs.rm(configDir, { recursive: true, force: true });
    await repo.cleanup();
  });

  const start = async (extra: { stdinDiff?: string } = {}) => {
    const result = await startServer({
      selection: { baseCommitish: 'HEAD', targetCommitish: '.' },
      preferredPort: randomPort(),
      host: '127.0.0.1',
      openBrowser: false,
      repoPath: repo.dir,
      ...extra,
    });
    server = result.server;
    const port = result.port;
    const entry = JSON.parse(await fs.readFile(registryFile(port), 'utf8')) as RegistryEntry;
    const session = (
      await rawRequest({ port, path: '/api/claude/session' })
    ).json<ClaudeSessionResponse>();
    const diff = (await rawRequest({ port, path: '/api/diff' })).json<{
      baseCommitish: string;
      targetCommitish: string;
    }>();
    const selection: DiffSelection = {
      baseCommitish: diff.baseCommitish,
      targetCommitish: diff.targetCommitish,
    };
    const stream = await openSse({
      port,
      path: '/api/claude/bridge/stream',
      headers: {
        authorization: `Bearer ${entry.bridgeToken}`,
        'x-difit-bridge-id': 'smoke',
        'x-difit-bridge-kind': 'mcp',
      },
    });
    streams.push(stream);
    await stream.next('hello');
    const bridge = (method: string, path: string, body?: unknown) =>
      rawRequest({
        port,
        method,
        path,
        headers: {
          authorization: `Bearer ${entry.bridgeToken}`,
          'content-type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const browserSend = (threads: DiffCommentThread[]) =>
      rawRequest({
        port,
        method: 'POST',
        path: '/api/claude/send',
        headers: {
          'x-difit-token': session.browserToken,
          'content-type': 'application/json',
          origin: `http://localhost:${port}`,
        },
        body: JSON.stringify({ selection, threads, kind: 'batch' }),
      });
    return { port, entry, stream, bridge, browserSend, selection };
  };

  it('registers, sends, replies with a snapshot footer and unregisters on close', async () => {
    await repo.writeFiles({ 'file1.txt': 'changed 1\n' });
    const { port, entry, stream, bridge, browserSend } = await start();
    expect(entry).toMatchObject({
      version: 1,
      port,
      pid: process.pid,
      repoRoot: repo.dir,
      worktreeId: 'main',
    });
    expect((await fs.stat(registryFile(port))).mode & 0o777).toBe(0o600);

    const sent = (await browserSend([userThread('t1', 'Rename it')])).json<ClaudeSendResponse>();
    expect(sent.sent).toEqual(['t1']);
    const event = (await stream.next('channel')) as ChannelEventPayload;
    expect(event.content).toContain('▶ NEW Rename it');
    expect(event.content).toContain('<diff>');

    await bridge('POST', '/api/claude/claim', { thread_ids: ['t1'] });
    await repo.writeFiles({ 'file1.txt': 'renamed\n' });
    const reply = await bridge('POST', '/api/claude/threads/t1/replies', {
      body: 'Renamed.',
      snapshot: true,
    });
    expect(reply.status).toBe(201);
    const output = reply.json<ReplyOutput>();
    expect(output).toMatchObject({ snapshot_status: 'created', snapshot: { seq: 1 } });

    const head = (await repo.headSha()).slice(0, 7);
    const comments = (await rawRequest({ port, path: '/api/comments-json' })).json<{
      threads: DiffCommentThread[];
    }>();
    expect(comments.threads[0]?.messages.at(-1)).toMatchObject({
      author: 'Claude',
      body: `Renamed.\n\ndifit snapshot #1 · ${output.snapshot?.short_sha} · from HEAD · ${head}`,
    });

    // The timeline shows the reply snapshot with its label and trigger.
    const timeline = (await rawRequest({ port, path: '/api/timeline' })).json<{
      points: Array<{ kind: string; snapshot?: { trigger: string; label: string } }>;
    }>();
    expect(timeline.points.find((p) => p.kind === 'snapshot')?.snapshot).toMatchObject({
      trigger: 'reply',
      label: '💬 Rename it',
    });

    server?.closeAllConnections();
    await new Promise((resolve) => server?.close(resolve));
    server = undefined;
    await vi.waitFor(async () => {
      await expect(fs.stat(registryFile(port))).rejects.toThrow();
    });
  });

  it('never dispatches from /api/comments or /api/comment-imports', async () => {
    const { port, stream } = await start();
    const posted = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comments',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ threads: [userThread('t2', 'From a sync')] }),
    });
    expect(posted.status).toBe(200);
    const imported = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comment-imports',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify([
        {
          type: 'thread',
          filePath: 'file1.txt',
          position: { side: 'new', line: 1 },
          body: 'imp',
          author: 'User',
        },
      ]),
    });
    expect(imported.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(stream.events.filter((e) => e.event === 'channel')).toEqual([]);
  });

  it('rejects a cross-origin text/plain write to /api/comments', async () => {
    const { port } = await start();
    const res = await rawRequest({
      port,
      method: 'POST',
      path: '/api/comments',
      headers: { 'content-type': 'text/plain', origin: 'https://evil.example' },
      body: JSON.stringify({ threads: [userThread('t3', 'injected')] }),
    });
    expect(res.status).toBe(403);
  });

  it('reports unavailable reply snapshots in stdin mode', async () => {
    const { bridge, browserSend } = await start({
      stdinDiff: 'diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n',
    });
    await browserSend([userThread('t4', 'why?')]);
    const reply = await bridge('POST', '/api/claude/threads/t4/replies', {
      body: 'because',
      snapshot: true,
    });
    expect(reply.json<ReplyOutput>()).toMatchObject({
      snapshot: null,
      snapshot_status: 'unavailable',
    });
  });
});
