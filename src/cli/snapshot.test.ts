import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveRepoContext } from '../server/local-history/repo-context.js';
import { listSnapshots } from '../server/local-history/snapshot-store.js';
import { createTestRepo, type TestRepo } from '../server/local-history/test-repo.js';
import type { SnapshotResult } from '../types/localHistory.js';

import { createSnapshotCommand, type SnapshotCommandDeps } from './snapshot.js';

interface CliRun {
  stdout: string;
  stderr: string;
  exitCode: number | undefined;
}

async function runCli(
  dir: string,
  args: string[],
  deps: Omit<SnapshotCommandDeps, 'cwd'> = {},
): Promise<CliRun> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => {
    out.push(parts.join(' '));
  });
  const error = vi.spyOn(console, 'error').mockImplementation((...parts: unknown[]) => {
    err.push(parts.join(' '));
  });
  process.exitCode = undefined;
  try {
    const command = createSnapshotCommand({ cwd: () => dir, ...deps })
      .exitOverride()
      .configureOutput({ writeErr: (text) => err.push(text.trimEnd()), writeOut: () => {} });
    await command.parseAsync(args, { from: 'user' });
    return {
      stdout: out.join('\n'),
      stderr: err.join('\n'),
      exitCode: typeof process.exitCode === 'number' ? process.exitCode : undefined,
    };
  } finally {
    log.mockRestore();
    error.mockRestore();
    process.exitCode = undefined;
  }
}

describe('difit snapshot', () => {
  let repo: TestRepo;

  const ctx = async () => {
    const resolved = await resolveRepoContext(repo.dir);
    if (!resolved) throw new Error('not a repo');
    return resolved;
  };

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  describe('create', () => {
    it('creates a snapshot and prints a one-line summary', async () => {
      await repo.writeFiles({ 'file1.txt': 'changed', 'new.txt': 'new' });
      const run = await runCli(repo.dir, ['--label', 'after refactor']);
      expect(run.exitCode).toBeUndefined();
      expect(run.stdout).toMatch(
        /^📸 snapshot #1 [0-9a-f]{7} \(2 files changed vs HEAD\) — after refactor$/,
      );
      expect(await listSnapshots(await ctx(), 'current')).toHaveLength(1);
    });

    it('compares a later snapshot with the previous one', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      await repo.writeFiles({ 'a.txt': '2' });
      const run = await runCli(repo.dir, []);
      expect(run.stdout).toMatch(/^📸 snapshot #2 [0-9a-f]{7} \(1 file changed vs #1\)$/);
    });

    it('reports unchanged and clean skips with exit code 0', async () => {
      expect((await runCli(repo.dir, [])).stdout).toBe('⏭  skipped: the working tree matches HEAD');
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      const run = await runCli(repo.dir, []);
      expect(run.stdout).toBe('⏭  skipped: no changes since #1');
      expect(run.exitCode).toBeUndefined();
    });

    it('prints a single JSON result with --json', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const created = JSON.parse((await runCli(repo.dir, ['--json'])).stdout) as SnapshotResult;
      expect(created).toMatchObject({ status: 'created', snapshot: { seq: 1, trigger: 'cli' } });
      const skipped = JSON.parse((await runCli(repo.dir, ['--json'])).stdout) as SnapshotResult;
      expect(skipped).toEqual({ status: 'skipped', reason: 'unchanged', detail: '#1' });
    });

    it('prints nothing with --quiet', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      const run = await runCli(repo.dir, ['--quiet']);
      expect(run.stdout).toBe('');
      expect(await listSnapshots(await ctx(), 'current')).toHaveLength(1);
    });

    it('lists left-out files and suggests excluding them', async () => {
      await repo.git('config', 'difit.snapshot.maxFileSize', '1k');
      await repo.writeFiles({ 'big.bin': 'x'.repeat(2048), 'ok.txt': 'ok' });
      const run = await runCli(repo.dir, []);
      expect(run.stdout.split('\n')).toEqual([
        expect.stringMatching(/^📸 snapshot #1 /),
        '⚠  left out 1 untracked file over difit.snapshot.maxFileSize (1 KiB): big.bin',
        '   Add them to .gitignore or difit.snapshot.exclude.',
      ]);
    });

    it('explains a too-many-untracked skip with the biggest directories', async () => {
      await repo.git('config', 'difit.snapshot.maxUntrackedFiles', '2');
      await repo.writeFiles({ 'data/1': '1', 'data/2': '2', 'x.txt': 'x' });
      const run = await runCli(repo.dir, []);
      expect(run.stdout.split('\n')).toEqual([
        '⚠  skipped: 3 untracked files exceed difit.snapshot.maxUntrackedFiles (2); biggest: data/ (2), ./ (1)',
        '   Add them to .gitignore or difit.snapshot.exclude.',
      ]);
      expect(run.exitCode).toBeUndefined();
    });

    it('fails with a clear error outside a git work tree', async () => {
      const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-cli-not-repo-')));
      const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
      process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
      try {
        const run = await runCli(dir, []);
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toBe(`Error: not inside a git work tree: ${dir}`);
      } finally {
        if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('rejects unexpected arguments', async () => {
      await expect(runCli(repo.dir, ['bogus'])).rejects.toThrow(/too many arguments/);
    });
  });

  describe('list', () => {
    it('shows the current group and whether automatic snapshots are on', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, ['--label', 'first try']);
      const head = (await repo.headSha()).slice(0, 7);

      const run = await runCli(repo.dir, ['list']);
      const lines = run.stdout.split('\n');
      expect(lines[0]).toBe('automatic snapshots: off (turn on with `difit snapshot enable`)');
      expect(lines[1]).toBe(`HEAD ${head} on main — 1 snapshot`);
      expect(lines[2]).toMatch(
        /^ {2}#1 {5}[0-9a-f]{7} {2}\d{4}-\d\d-\d\d \d\d:\d\d:\d\d {2}cli {5}first try$/,
      );

      await repo.git('config', 'difit.snapshot.enabled', 'true');
      expect((await runCli(repo.dir, ['list'])).stdout.split('\n')[0]).toBe(
        'automatic snapshots: on',
      );
    });

    it('includes previous HEADs with --all', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      const oldHead = (await repo.headSha()).slice(0, 7);
      await repo.commit('second commit');

      expect((await runCli(repo.dir, ['list'])).stdout).not.toContain('previous HEAD');
      const run = await runCli(repo.dir, ['list', '--all']);
      expect(run.stdout).toContain(`previous HEAD ${oldHead} "commit 1" — 1 snapshot`);
    });

    it('prints JSON with --json, not the create command', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      const data = JSON.parse((await runCli(repo.dir, ['list', '--json'])).stdout) as {
        enabled: boolean;
        worktreeId: string;
        branch: string;
        snapshots: unknown[];
      };
      expect(data).toMatchObject({ enabled: false, worktreeId: 'main', branch: 'main' });
      expect(data.snapshots).toHaveLength(1);
      expect(await listSnapshots(await ctx(), 'current')).toHaveLength(1);
    });
  });

  describe('prune', () => {
    it('applies the retention policy', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      await repo.commit('move HEAD');
      await repo.git('config', 'difit.snapshot.maxStaleGroups', '0');

      expect((await runCli(repo.dir, ['prune'])).stdout).toBe('🧹 pruned 1 snapshot');
      expect(JSON.parse((await runCli(repo.dir, ['prune', '--json'])).stdout)).toEqual({
        pruned: 0,
      });
    });

    it('does nothing during an in-progress operation', async () => {
      await repo.writeFiles({ '.git/MERGE_HEAD': `${await repo.headSha()}\n` });
      expect((await runCli(repo.dir, ['prune'])).stdout).toBe(
        '⏭  prune skipped: merge in progress',
      );
    });
  });

  describe('clear', () => {
    beforeEach(async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await runCli(repo.dir, []);
      await repo.commit('move HEAD');
      await repo.writeFiles({ 'a.txt': '2' });
      await runCli(repo.dir, []);
    });

    it('deletes only previous-HEAD groups with --stale --yes', async () => {
      expect((await runCli(repo.dir, ['clear', '--stale', '--yes'])).stdout).toBe(
        '🗑  deleted 1 snapshot',
      );
      expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(1);
    });

    it('deletes every snapshot of the worktree with --yes', async () => {
      expect((await runCli(repo.dir, ['clear', '-y'])).stdout).toBe('🗑  deleted 2 snapshots');
      expect(await listSnapshots(await ctx(), 'worktree')).toEqual([]);
      expect((await runCli(repo.dir, ['clear', '-y'])).stdout).toBe('nothing to clear');
    });

    it('asks for confirmation when interactive', async () => {
      const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
      const deps = { confirm, isInteractive: () => true };

      expect((await runCli(repo.dir, ['clear'], deps)).stdout).toBe('cancelled');
      expect(confirm).toHaveBeenLastCalledWith('Delete 2 snapshots in worktree main? [Y/n] ');
      expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(2);

      expect((await runCli(repo.dir, ['clear'], deps)).stdout).toBe('🗑  deleted 2 snapshots');
    });

    it('refuses without --yes when it cannot prompt', async () => {
      const run = await runCli(repo.dir, ['clear', '--stale'], { isInteractive: () => false });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toBe(
        'Error: refusing to delete 1 snapshot from previous HEADs without confirmation; pass --yes',
      );
      expect(await listSnapshots(await ctx(), 'worktree')).toHaveLength(2);
    });
  });

  describe('enable / disable', () => {
    it('sets and unsets difit.snapshot.enabled in the local config', async () => {
      expect((await runCli(repo.dir, ['enable'])).stdout).toBe(
        `automatic snapshots: on for ${repo.dir}`,
      );
      expect(await repo.git('config', '--local', 'difit.snapshot.enabled')).toBe('true');

      expect((await runCli(repo.dir, ['disable'])).stdout).toBe(
        `automatic snapshots: off for ${repo.dir}`,
      );
      await expect(repo.git('config', '--local', 'difit.snapshot.enabled')).rejects.toThrow();
      // Disabling twice is fine.
      expect((await runCli(repo.dir, ['disable'])).exitCode).toBeUndefined();
    });

    it('overrides a global enable with a local false', async () => {
      const globalDir = await fs.mkdtemp(join(tmpdir(), 'difit-global-config-'));
      const globalConfig = join(globalDir, 'gitconfig');
      await fs.writeFile(globalConfig, '[difit "snapshot"]\n\tenabled = true\n');
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = globalConfig;
      try {
        await runCli(repo.dir, ['disable']);
        expect(await repo.git('config', '--local', 'difit.snapshot.enabled')).toBe('false');
        expect(await repo.git('config', 'difit.snapshot.enabled')).toBe('false');
      } finally {
        process.env.GIT_CONFIG_GLOBAL = saved;
        await fs.rm(globalDir, { recursive: true, force: true });
      }
    });
  });

  describe('--hook', () => {
    let stateDir: string;

    const payload = (event: string, extra: Record<string, string> = {}) =>
      JSON.stringify({ hook_event_name: event, session_id: 'session-1', cwd: repo.dir, ...extra });
    const runHook = (input: string, dir = repo.dir) =>
      runCli(dir, ['--hook'], { readStdin: async () => input, stateDir: () => stateDir });
    const readLog = async () =>
      (await fs.readFile(join(stateDir, 'snapshot.log'), 'utf8')).trimEnd().split('\n');

    beforeEach(async () => {
      stateDir = join(await fs.mkdtemp(join(tmpdir(), 'difit-hook-cli-')), 'state');
      await repo.git('config', 'difit.snapshot.enabled', 'true');
    });

    afterEach(async () => {
      await fs.rm(join(stateDir, '..'), { recursive: true, force: true });
    });

    it('takes an unlabelled prompt snapshot, then a stop snapshot named after the prompt', async () => {
      await repo.writeFiles({ 'manual.txt': 'edited by hand' });
      const first = await runHook(
        payload('UserPromptSubmit', { prompt: 'add login form\nwith validation' }),
      );
      await repo.writeFiles({ 'login.ts': 'export {}' });
      const second = await runHook(payload('Stop'));

      for (const run of [first, second]) {
        expect(run).toEqual({ stdout: '', stderr: '', exitCode: undefined });
      }
      const snapshots = await listSnapshots(await ctx(), 'current');
      expect(snapshots.map((s) => [s.seq, s.trigger, s.label, s.sessionId])).toEqual([
        [1, 'prompt', null, 'session-1'],
        [2, 'stop', 'add login form', 'session-1'],
      ]);
      const log = await readLog();
      expect(log).toHaveLength(2);
      expect(log[0]).toMatch(
        new RegExp(
          `^\\S+Z UserPromptSubmit session=session-1 ${repo.dir} created #1 [0-9a-f]{7} \\(\\d+ ms\\)$`,
        ),
      );
      expect(log[1]).toMatch(/ Stop session=session-1 .* created #2 [0-9a-f]{7} — add login form /);
    });

    it('keeps the label when the prompt snapshot is skipped as clean', async () => {
      await runHook(payload('UserPromptSubmit', { prompt: 'write tests' }));
      await repo.writeFiles({ 'a.test.ts': 'test' });
      await runHook(payload('Stop'));
      const snapshots = await listSnapshots(await ctx(), 'current');
      expect(snapshots.map((s) => [s.seq, s.trigger, s.label])).toEqual([
        [1, 'stop', 'write tests'],
      ]);
      expect((await readLog())[0]).toContain(' skipped clean ');
    });

    it('does nothing where automatic snapshots are not enabled', async () => {
      await repo.git('config', '--unset', 'difit.snapshot.enabled');
      await repo.writeFiles({ 'a.txt': '1' });
      const run = await runHook(payload('UserPromptSubmit', { prompt: 'hello' }));
      expect(run).toEqual({ stdout: '', stderr: '', exitCode: undefined });
      expect(await listSnapshots(await ctx(), 'current')).toHaveLength(0);
      expect((await readLog())[0]).toContain(' skipped disabled ');
      // Disabled repos don't touch the label state.
      expect(await fs.readdir(stateDir)).toEqual(['snapshot.log']);
    });

    it('resolves the repository from the payload cwd, not the process cwd', async () => {
      await repo.writeFiles({ 'sub/a.txt': '1' });
      const elsewhere = await fs.mkdtemp(join(tmpdir(), 'difit-hook-elsewhere-'));
      try {
        const input = JSON.stringify({ hook_event_name: 'Stop', cwd: join(repo.dir, 'sub') });
        const run = await runHook(input, elsewhere);
        expect(run.exitCode).toBeUndefined();
        expect(await listSnapshots(await ctx(), 'current')).toHaveLength(1);
      } finally {
        await fs.rm(elsewhere, { recursive: true, force: true });
      }
    });

    it('exits 0 silently outside a repository and with an invalid payload', async () => {
      const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-hook-not-repo-')));
      const savedCeiling = process.env.GIT_CEILING_DIRECTORIES;
      process.env.GIT_CEILING_DIRECTORIES = dirname(dir);
      try {
        const outside = await runHook(JSON.stringify({ hook_event_name: 'Stop', cwd: dir }));
        const invalid = await runHook('{not json', dir);
        for (const run of [outside, invalid]) {
          expect(run).toEqual({ stdout: '', stderr: '', exitCode: undefined });
        }
        const log = await readLog();
        expect(log[0]).toContain(` Stop session=- ${dir} skipped not-a-repo `);
        expect(log[1]).toContain(` - session=- ${dir} skipped not-a-repo `);
      } finally {
        if (savedCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
        else process.env.GIT_CEILING_DIRECTORIES = savedCeiling;
        await fs.rm(dir, { recursive: true, force: true });
      }
    });

    it('exits 0 silently and logs the error when git fails', async () => {
      await repo.writeFiles({ 'a.txt': '1' });
      await fs.writeFile(join(repo.dir, '.git', 'index'), 'corrupt index');
      const run = await runHook(payload('Stop'));
      expect(run).toEqual({ stdout: '', stderr: '', exitCode: undefined });
      expect((await readLog())[0]).toMatch(/ Stop session=session-1 .* error: .*index/);
    });
  });
});
