import type { Response } from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DiffMode, type WatchEvent } from '../../types/watch.js';
import { FileWatcherService } from '../file-watcher.js';

import { resolveRepoContext, type RepoContext } from './repo-context.js';
import { createSnapshot } from './snapshot-store.js';
import {
  isRelevantGitPath,
  startSnapshotWatcher,
  type SnapshotWatcher,
} from './snapshot-watcher.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

/** Debounce used by these tests (250 ms in the server). */
const DEBOUNCE_MS = 50;
/** Long enough for event delivery + the debounce + the fingerprint check. */
const SETTLE_MS = 400;
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

async function contextOf(dir: string): Promise<RepoContext> {
  const ctx = await resolveRepoContext(dir);
  if (!ctx) throw new Error('not a repo');
  return ctx;
}

async function snapshot(dir: string, files: Record<string, string>, write: TestRepo['writeFiles']) {
  await write(files);
  const result = await createSnapshot(await contextOf(dir), { trigger: 'cli' });
  if (result.status !== 'created') throw new Error(`snapshot ${result.reason}`);
  return result.snapshot;
}

describe('isRelevantGitPath', () => {
  const options = { worktreeId: 'main', headPath: 'HEAD' };

  it.each([
    ['HEAD', true],
    ['refs/difit/wip/main/abc/0001', true],
    ['refs/difit/wip/main/abc/0001.lock', true],
    ['refs/heads/feature', true],
    ['packed-refs', true],
    ['packed-refs.lock', true],
    ['reftable/tables.list', true],
    ['refs/difit/wip/wt-other/abc/0001', false],
    ['refs/tags/v1', false],
    ['refs/remotes/origin/main', false],
    ['index', false],
    ['ORIG_HEAD', false],
    ['worktrees/other/HEAD', false],
    // Created in one go with the first snapshot.
    ['refs/difit', true],
    ['refs/difit/wip', true],
    ['refs/difit/wip/main', true],
    ['refs/difit/wip/mainline', false],
    ['refs', false],
  ])('%s → %s', (path, expected) => {
    expect(isRelevantGitPath(path, options)).toBe(expected);
  });

  it("uses the linked worktree's own HEAD", () => {
    const linked = { worktreeId: 'wt-feature', headPath: 'worktrees/feature/HEAD' };
    expect(isRelevantGitPath('worktrees/feature/HEAD', linked)).toBe(true);
    expect(isRelevantGitPath('HEAD', linked)).toBe(false);
  });
});

describe('startSnapshotWatcher', () => {
  let repo: TestRepo;
  let watcher: SnapshotWatcher | undefined;
  let events: WatchEvent[];
  let onHeadChange: ReturnType<typeof vi.fn<() => void>>;

  const watch = async (dir: string) => {
    watcher = await startSnapshotWatcher({
      ctx: await contextOf(dir),
      broadcast: (event) => events.push(event),
      onHeadChange,
      debounceMs: DEBOUNCE_MS,
      onWarning: () => {},
    });
  };

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
    events = [];
    onHeadChange = vi.fn<() => void>();
  });

  afterEach(async () => {
    await watcher?.stop();
    watcher = undefined;
    await repo.cleanup();
  });

  it('broadcasts once when another process creates a snapshot', async () => {
    await watch(repo.dir);
    const created = await snapshot(repo.dir, { 'a.txt': '1' }, repo.writeFiles);
    await settle();
    expect(events).toEqual([
      {
        type: 'timelineChanged',
        fingerprint: `${await repo.headSha()}:${created.sha}`,
        timestamp: expect.any(String) as unknown,
      },
    ]);
    expect(onHeadChange).not.toHaveBeenCalled();
  });

  it('keeps seeing snapshots after the first one created the ref directories', async () => {
    await watch(repo.dir);
    for (const content of ['1', '2', '3']) {
      await snapshot(repo.dir, { 'a.txt': content }, repo.writeFiles);
      await settle();
    }
    expect(events).toHaveLength(3);
  });

  it('broadcasts and invalidates the diff cache when HEAD moves', async () => {
    await watch(repo.dir);
    await repo.commit('commit 2', { 'b.txt': 'b' });
    await settle();
    expect(events).toHaveLength(1);
    expect(onHeadChange).toHaveBeenCalledTimes(1);
  });

  it('stays quiet on unrelated ref activity', async () => {
    await snapshot(repo.dir, { 'a.txt': '1' }, repo.writeFiles);
    await watch(repo.dir);
    await repo.git('tag', 'v1');
    // Rewrites packed-refs and removes the loose refs (snapshot refs included).
    await repo.git('pack-refs', '--all');
    await settle();
    expect(events).toEqual([]);
  });

  it("ignores the main worktree's snapshots in a linked worktree", async () => {
    const linked = await repo.addWorktree('feature');
    await watch(linked.dir);
    await snapshot(repo.dir, { 'a.txt': '1' }, repo.writeFiles);
    await settle();
    expect(events).toEqual([]);

    await snapshot(linked.dir, { 'b.txt': '1' }, linked.writeFiles);
    await settle();
    expect(events).toHaveLength(1);
  });
});

describe('FileWatcherService in DOT mode', () => {
  let repo: TestRepo;
  let service: FileWatcherService;
  let written: string[];

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
    service = new FileWatcherService();
    written = [];
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await service.start(DiffMode.DOT, repo.dir, DEBOUNCE_MS);
    // Fake SSE client.
    service.addClient({ write: (chunk: string) => written.push(chunk) } as unknown as Response);
    await settle();
    written = [];
  });

  afterEach(async () => {
    await service.stop();
    vi.restoreAllMocks();
    await repo.cleanup();
  });

  const reloads = () => written.filter((chunk) => chunk.includes('"type":"reload"'));

  it('sends no reload when a snapshot is created', async () => {
    // Untracked file written before the watcher settles, so only the snapshot happens below.
    await repo.writeFiles({ 'a.txt': '1' });
    await settle();
    written = [];

    const result = await createSnapshot(await contextOf(repo.dir), { trigger: 'cli' });
    expect(result.status).toBe('created');
    await settle();
    expect(reloads()).toEqual([]);

    // Control: a real file change still reloads.
    await repo.writeFiles({ 'a.txt': '2' });
    await settle();
    expect(reloads()).toHaveLength(1);
  });
});
