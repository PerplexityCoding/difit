import type { Server } from 'node:http';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TimelineResponse } from '../../types/localHistory.js';
import { startServer } from '../server.js';

import { createTestRepo, type TestRepo } from './test-repo.js';

const { fetch } = await import('undici');

// startServer treats 0 as "default port" (4966) and moves up when a port is busy.
const randomPort = () => 40_000 + Math.floor(Math.random() * 20_000);

// Smoke test of the server.ts wiring with the real diff parser.
describe('startServer with local history', () => {
  let repo: TestRepo;
  let server: Server | undefined;

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) await new Promise((resolve) => server?.close(resolve));
    server = undefined;
    await repo.cleanup();
  });

  it('serves /api/timeline and shows untracked files in the initial `.` diff', async () => {
    await repo.writeFiles({ 'new.txt': 'new\n' });
    const result = await startServer({
      selection: { baseCommitish: 'HEAD', targetCommitish: '.' },
      preferredPort: randomPort(),
      host: '127.0.0.1',
      openBrowser: false,
      repoPath: repo.dir,
    });
    server = result.server;
    // Untracked-only changes are not an empty diff any more.
    expect(result.isEmpty).toBe(false);

    const base = `http://127.0.0.1:${result.port}`;
    const timeline = await fetch(`${base}/api/timeline`);
    expect(timeline.status).toBe(200);
    expect(((await timeline.json()) as TimelineResponse).points.map((p) => p.kind)).toEqual([
      'commit',
      'live',
    ]);

    const diff = (await (await fetch(`${base}/api/diff`)).json()) as {
      files: Array<{ path: string; status: string }>;
    };
    expect(diff.files.map((f) => [f.path, f.status])).toEqual([['new.txt', 'added']]);
  });

  it('answers 400 for /api/timeline in stdin mode', async () => {
    const result = await startServer({
      stdinDiff: 'diff --git a/x b/x\n',
      preferredPort: randomPort(),
      host: '127.0.0.1',
      openBrowser: false,
      repoPath: repo.dir,
    });
    server = result.server;
    const res = await fetch(`http://127.0.0.1:${result.port}/api/timeline`);
    expect(res.status).toBe(400);
  });
});
