import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SnapshotResult, TimelineResponse } from '../../types/localHistory.js';
import { GitDiffParser } from '../git-diff.js';

import { resolveRepoContext } from './repo-context.js';
import { registerLocalHistory, type LocalHistory } from './routes.js';
import { createSnapshot, listSnapshots } from './snapshot-store.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

const { fetch } = await import('undici');

describe('registerLocalHistory', () => {
  let repo: TestRepo;
  let server: Server;
  let base: string;
  let localHistory: LocalHistory;
  let parser: GitDiffParser;

  const listen = async (enabled = true) => {
    const app = express();
    app.use(express.json());
    parser = new GitDiffParser(repo.dir);
    localHistory = registerLocalHistory({
      app,
      parser,
      repositoryPath: repo.dir,
      enabled,
      onWarning: () => {},
    });
    server = await new Promise<Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  const ctx = async () => {
    const resolved = await resolveRepoContext(repo.dir);
    if (!resolved) throw new Error('not a repo');
    return resolved;
  };

  const getTimeline = async () => {
    const res = await fetch(`${base}/api/timeline`);
    expect(res.status).toBe(200);
    return (await res.json()) as TimelineResponse;
  };

  const postSnapshot = (body: unknown = {}) =>
    fetch(`${base}/api/snapshots`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    await repo.cleanup();
  });

  describe('enabled', () => {
    beforeEach(async () => {
      await listen();
    });

    it('serves the timeline', async () => {
      await repo.writeFiles({ 'new.txt': 'new' });
      const timeline = await getTimeline();
      expect(timeline).toMatchObject({
        version: 1,
        head: { sha: await repo.headSha(), branch: 'main', detached: false, unborn: false },
        baseRef: 'main',
        omittedCommits: 0,
        operationInProgress: null,
        staleGroups: [],
      });
      expect(timeline.points.map((p) => p.kind)).toEqual(['commit', 'live']);
      expect(timeline.points.at(-1)).toMatchObject({ sameAsPrevious: false, warning: null });
    });

    it('creates a ui snapshot (201), then reports the skip (200)', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const created = await postSnapshot({ label: 'from the button' });
      expect(created.status).toBe(201);
      expect((await created.json()) as SnapshotResult).toMatchObject({
        status: 'created',
        snapshot: { seq: 1, trigger: 'ui', label: 'from the button' },
      });

      const skipped = await postSnapshot();
      expect(skipped.status).toBe(200);
      expect(await skipped.json()).toEqual({
        status: 'skipped',
        reason: 'unchanged',
        detail: '#1',
      });

      expect((await getTimeline()).points.map((p) => p.kind)).toEqual([
        'commit',
        'snapshot',
        'live',
      ]);
    });

    it('works without automatic snapshots being enabled and rejects a bad label', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      expect((await postSnapshot({ label: 42 })).status).toBe(400);
      expect((await postSnapshot()).status).toBe(201);
    });

    it('deletes a stale group and refuses the current one', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await postSnapshot();
      const oldHead = await repo.headSha();
      await repo.commit('commit 2');
      await repo.writeFiles({ 'a.txt': '2' });
      await postSnapshot();
      const head = await repo.headSha();

      const current = await fetch(`${base}/api/snapshots/groups/${head}`, { method: 'DELETE' });
      expect(current.status).toBe(409);

      const stale = await fetch(`${base}/api/snapshots/groups/${oldHead}`, { method: 'DELETE' });
      expect(stale.status).toBe(200);
      expect(await stale.json()).toEqual({ deleted: 1 });
      expect((await listSnapshots(await ctx(), 'worktree')).map((s) => s.baseHeadSha)).toEqual([
        head,
      ]);

      const invalid = await fetch(`${base}/api/snapshots/groups/HEAD`, { method: 'DELETE' });
      expect(invalid.status).toBe(400);
    });

    it('diffs `.` against the live tree from the moment it is registered', async () => {
      await repo.writeFiles({ 'new.txt': 'new\n' });
      const diff = await parser.parseDiff({ baseCommitish: 'HEAD', targetCommitish: '.' });
      expect(diff.files.map((f) => [f.path, f.status])).toEqual([['new.txt', 'added']]);
    });

    it('names snapshot targets in prompt contexts', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const first = await createSnapshot(await ctx(), { trigger: 'cli' });
      await repo.writeFiles({ 'a.txt': '2' });
      const second = await createSnapshot(await ctx(), { trigger: 'cli' });
      if (first.status !== 'created' || second.status !== 'created') throw new Error('skipped');
      // Snapshots made by another process are picked up at start() or on the next API call.
      await localHistory.start();

      const head = (await repo.headSha()).slice(0, 7);
      const a = first.snapshot.shortSha;
      const b = second.snapshot.shortSha;
      expect(localHistory.promptContext({ baseCommitish: a, targetCommitish: b })).toEqual({
        requestedBaseCommitish: a,
        requestedTargetCommitish: b,
        baseMode: undefined,
        note: 'difit snapshot #1 → #2; line numbers refer to snapshot #2, not the current files',
      });
      expect(localHistory.promptContext({ baseCommitish: head, targetCommitish: a })?.note).toBe(
        'difit snapshot #1; line numbers refer to snapshot #1, not the current files',
      );
      expect(
        localHistory.promptContext({ baseCommitish: a, targetCommitish: '.' }),
      ).toBeUndefined();
      expect(
        localHistory.promptContext({ baseCommitish: head, targetCommitish: head }),
      ).toBeUndefined();
    });

    it('prunes at start()', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await postSnapshot();
      await repo.commit('commit 2');
      await repo.git('config', 'difit.snapshot.maxStaleGroups', '0');
      await localHistory.start();
      expect(await listSnapshots(await ctx(), 'worktree')).toEqual([]);
    });
  });

  describe('takeSnapshot (difit fork: claude replies)', () => {
    beforeEach(async () => {
      await listen();
    });

    it('creates a reply snapshot that parses back with its trigger, and reports the base', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const first = await localHistory.takeSnapshot({ trigger: 'reply', label: '💬 rename it' });
      expect(first).toMatchObject({
        result: {
          status: 'created',
          snapshot: { seq: 1, trigger: 'reply', label: '💬 rename it' },
        },
        previous: null,
        headSha: await repo.headSha(),
      });
      expect(first?.latest?.seq).toBe(1);

      await repo.writeFiles({ 'a.txt': '2' });
      const second = await localHistory.takeSnapshot({ trigger: 'reply', label: 'next' });
      expect(second?.previous?.seq).toBe(1);
      expect(second?.latest?.seq).toBe(2);

      const listed = await listSnapshots(await ctx(), 'worktree');
      expect(listed.map((s) => s.trigger)).toEqual(['reply', 'reply']);
    });

    it('reports unchanged with the latest snapshot, and clean with none', async () => {
      expect((await localHistory.takeSnapshot({ trigger: 'reply', label: null }))?.result).toEqual({
        status: 'skipped',
        reason: 'clean',
      });
      await repo.writeFiles({ 'a.txt': '1' });
      await localHistory.takeSnapshot({ trigger: 'reply', label: null });
      const again = await localHistory.takeSnapshot({ trigger: 'reply', label: null });
      expect(again?.result).toMatchObject({ status: 'skipped', reason: 'unchanged' });
      expect(again?.latest?.seq).toBe(1);
    });

    it('ignores difit.snapshot.enabled unless onlyIfEnabled is set', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const gated = await localHistory.takeSnapshot({
        trigger: 'prompt',
        label: null,
        onlyIfEnabled: true,
      });
      expect(gated?.result).toEqual({ status: 'skipped', reason: 'disabled' });
      expect(
        (await localHistory.takeSnapshot({ trigger: 'reply', label: null }))?.result.status,
      ).toBe('created');
      await repo.git('config', 'difit.snapshot.enabled', 'true');
      await repo.writeFiles({ 'a.txt': '2' });
      const allowed = await localHistory.takeSnapshot({
        trigger: 'prompt',
        label: null,
        onlyIfEnabled: true,
      });
      expect(allowed?.result.status).toBe('created');
    });
  });

  describe('disabled (stdin mode)', () => {
    beforeEach(async () => {
      await listen(false);
    });

    it('answers 400 on every route and leaves the diff parser alone', async () => {
      const setLiveTreeResolver = vi.spyOn(parser, 'setLiveTreeResolver');
      expect((await fetch(`${base}/api/timeline`)).status).toBe(400);
      expect((await postSnapshot()).status).toBe(400);
      const head = await repo.headSha();
      expect(
        (await fetch(`${base}/api/snapshots/groups/${head}`, { method: 'DELETE' })).status,
      ).toBe(400);
      await localHistory.start();
      expect(await localHistory.takeSnapshot({ trigger: 'reply', label: null })).toBeNull();
      expect(setLiveTreeResolver).not.toHaveBeenCalled();
      expect(await listSnapshots(await ctx(), 'worktree')).toEqual([]);

      await repo.writeFiles({ 'new.txt': 'new\n' });
      const diff = await parser.parseDiff({ baseCommitish: 'HEAD', targetCommitish: '.' });
      expect(diff.files).toEqual([]);
    });
  });
});
