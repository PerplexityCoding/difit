import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registryDir, writeRegistryEntry } from '../../server/claude-replies/registry.js';
import { createTestRepo, type TestRepo } from '../../server/local-history/test-repo.js';
import type { RegistryEntry } from '../../types/claudeReplies.js';

import { createDiscovery, entryKey, resolveBridgeRepo, type Discovery } from './discovery.js';

function entry(port: number, repoRoot: string, extra: Partial<RegistryEntry> = {}): RegistryEntry {
  return {
    version: 1,
    port,
    address: '127.0.0.1',
    pid: process.pid,
    repoRoot,
    worktreeId: null,
    bridgeToken: 'c'.repeat(64),
    startedAt: `2026-11-29T10:00:00.000Z`,
    difitVersion: 'test',
    ...extra,
  };
}

describe('resolveBridgeRepo', () => {
  let repo: TestRepo;

  beforeEach(async () => {
    repo = await createTestRepo({ commits: 1 });
  });

  afterEach(async () => {
    await repo.cleanup();
  });

  it('uses --repo, then CLAUDE_PROJECT_DIR, then the cwd, each through the git toplevel', async () => {
    const sub = join(repo.dir, 'src', 'deep');
    await fs.mkdir(sub, { recursive: true });
    expect(await resolveBridgeRepo({ repo: sub, env: {}, cwd: '/' })).toBe(repo.dir);
    expect(await resolveBridgeRepo({ env: { CLAUDE_PROJECT_DIR: sub }, cwd: '/' })).toBe(repo.dir);
    expect(await resolveBridgeRepo({ env: {}, cwd: sub })).toBe(repo.dir);
  });

  it('keeps linked worktrees separate', async () => {
    const worktree = await repo.addWorktree('feature');
    expect(await resolveBridgeRepo({ repo: worktree.dir, env: {} })).toBe(worktree.dir);
  });

  it('falls back to the directory itself outside git', async () => {
    const dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-nogit-')));
    try {
      expect(await resolveBridgeRepo({ repo: dir, env: {} })).toBe(dir);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('createDiscovery', () => {
  let configDir: string;
  let repoRoot: string;
  let otherRoot: string;
  let discovery: Discovery | undefined;
  const previous = process.env.DIFIT_CONFIG_DIR;

  beforeEach(async () => {
    configDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-discovery-')));
    process.env.DIFIT_CONFIG_DIR = configDir;
    repoRoot = join(configDir, 'repo');
    otherRoot = join(configDir, 'other');
    await fs.mkdir(repoRoot);
    await fs.mkdir(otherRoot);
  });

  afterEach(async () => {
    discovery?.close();
    discovery = undefined;
    if (previous === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = previous;
    await fs.rm(configDir, { recursive: true, force: true });
  });

  const setup = (opts: { port?: number; healthy?: (e: RegistryEntry) => boolean } = {}) => {
    const added: RegistryEntry[] = [];
    const closed: number[] = [];
    const logs: string[] = [];
    discovery = createDiscovery({
      repoRoot,
      port: opts.port,
      pollMs: 60_000,
      log: (m) => logs.push(m),
      checkHealth: async (e) => opts.healthy?.(e) ?? true,
      onAdd(e) {
        added.push(e);
        return { close: () => closed.push(e.port) };
      },
    });
    return { discovery, added, closed, logs };
  };

  it('creates the registry directory and attaches to a server that appears later', async () => {
    const { discovery: d, added } = setup();
    await d.start();
    expect((await fs.stat(registryDir())).isDirectory()).toBe(true);
    expect(added).toHaveLength(0);

    await writeRegistryEntry(entry(4966, repoRoot));
    // Picked up by fs.watch (no manual scan; the poll is 60 s here).
    await vi.waitFor(() => expect(added.map((e) => e.port)).toEqual([4966]), { timeout: 3000 });
    expect(d.keys()).toEqual([entryKey(entry(4966, repoRoot))]);
  });

  it('ignores foreign repositories, dead pids, failed health checks and bad modes', async () => {
    const { discovery: d, added, logs } = setup({ healthy: (e) => e.port !== 4970 });
    await writeRegistryEntry(entry(4966, otherRoot));
    await writeRegistryEntry(entry(4967, repoRoot, { pid: 2 ** 30 }));
    await writeRegistryEntry(entry(4968, repoRoot));
    await fs.chmod(join(registryDir(), '4968.json'), 0o644);
    await writeRegistryEntry(entry(4970, repoRoot));
    await writeRegistryEntry(entry(4969, repoRoot));
    await d.start();
    expect(added.map((e) => e.port)).toEqual([4969]);
    expect(logs.some((m) => m.includes('4967.json') && m.includes('not running'))).toBe(true);
    expect(logs.some((m) => m.includes('4968.json') && m.includes('mode 644'))).toBe(true);
    expect(logs.some((m) => m.includes('4970.json') && m.includes('health'))).toBe(true);

    // Problems are logged once, not on every poll.
    const count = logs.length;
    await d.scan();
    expect(logs).toHaveLength(count);
  });

  it('pins one server with --port, whatever its repository', async () => {
    const { discovery: d, added } = setup({ port: 4967 });
    await writeRegistryEntry(entry(4966, repoRoot));
    await writeRegistryEntry(entry(4967, otherRoot));
    await d.start();
    expect(added.map((e) => e.port)).toEqual([4967]);
  });

  it('closes the link when the entry goes away or the server restarts', async () => {
    const { discovery: d, added, closed } = setup();
    await writeRegistryEntry(entry(4966, repoRoot));
    await d.start();
    expect(added).toHaveLength(1);

    // Restart on the same port: a new entry (other start time).
    await writeRegistryEntry(entry(4966, repoRoot, { startedAt: '2026-11-29T11:00:00.000Z' }));
    await d.scan();
    expect(closed).toEqual([4966]);
    expect(added).toHaveLength(2);

    await fs.rm(join(registryDir(), '4966.json'));
    await d.scan();
    expect(closed).toEqual([4966, 4966]);
    expect(d.keys()).toEqual([]);
  });

  it('does not re-add an entry whose link gave up until its file changes', async () => {
    const { discovery: d, added, closed } = setup();
    const first = entry(4966, repoRoot);
    await writeRegistryEntry(first);
    await d.start();
    d.markDead(entryKey(first));
    expect(closed).toEqual([4966]);
    await d.scan();
    expect(added).toHaveLength(1);

    await writeRegistryEntry(entry(4966, repoRoot, { startedAt: '2026-11-29T12:00:00.000Z' }));
    await d.scan();
    expect(added).toHaveLength(2);
  });

  it('closes every link on close', async () => {
    const { discovery: d, closed } = setup();
    await writeRegistryEntry(entry(4966, repoRoot));
    await writeRegistryEntry(entry(4967, repoRoot));
    await d.start();
    d.close();
    expect(closed.sort((a, b) => a - b)).toEqual([4966, 4967]);
  });
});
