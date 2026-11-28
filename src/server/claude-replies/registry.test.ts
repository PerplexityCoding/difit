import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RegistryEntry } from '../../types/claudeReplies.js';

import {
  isPidAlive,
  listRegistryEntries,
  registryDir,
  removeDeadEntries,
  removeRegistryEntry,
  removeRegistryEntrySync,
  writeRegistryEntry,
} from './registry.js';

const entry = (over: Partial<RegistryEntry> = {}): RegistryEntry => ({
  version: 1,
  port: 4966,
  address: '127.0.0.1',
  pid: process.pid,
  repoRoot: '/repo',
  worktreeId: 'main',
  bridgeToken: 'a'.repeat(64),
  startedAt: '2026-11-29T10:00:00.000Z',
  difitVersion: 'test',
  ...over,
});

// A pid that is very unlikely to exist.
const DEAD_PID = 2 ** 22 - 3;

describe('registry', () => {
  let configDir: string;
  const previous = process.env.DIFIT_CONFIG_DIR;

  beforeEach(async () => {
    configDir = await fs.mkdtemp(join(tmpdir(), 'difit-registry-'));
    process.env.DIFIT_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    if (previous === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = previous;
    await fs.rm(configDir, { recursive: true, force: true });
  });

  it('writes 0600 files in a 0700 directory, under DIFIT_CONFIG_DIR', async () => {
    const file = await writeRegistryEntry(entry());
    expect(file).toBe(join(configDir, 'state', 'servers', '4966.json'));
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
    expect((await fs.stat(registryDir())).mode & 0o777).toBe(0o700);
    const listed = await listRegistryEntries();
    expect(listed).toEqual([{ entry: entry(), file, problem: null }]);
  });

  it('tightens an existing directory to 0700', async () => {
    await fs.mkdir(registryDir(), { recursive: true, mode: 0o755 });
    await fs.chmod(registryDir(), 0o755);
    await writeRegistryEntry(entry());
    expect((await fs.stat(registryDir())).mode & 0o777).toBe(0o700);
  });

  it('overwrites atomically and leaves no temp files', async () => {
    await writeRegistryEntry(entry());
    await writeRegistryEntry(entry({ startedAt: '2026-11-29T11:00:00.000Z' }));
    expect(await fs.readdir(registryDir())).toEqual(['4966.json']);
    expect((await listRegistryEntries())[0]?.entry?.startedAt).toBe('2026-11-29T11:00:00.000Z');
  });

  it('removes an entry only for the owning pid', async () => {
    await writeRegistryEntry(entry());
    expect(await removeRegistryEntry(4966, DEAD_PID)).toBe(false);
    expect(await listRegistryEntries()).toHaveLength(1);
    expect(await removeRegistryEntry(4966, process.pid)).toBe(true);
    expect(await listRegistryEntries()).toEqual([]);
  });

  it('removes synchronously for the owning pid', async () => {
    await writeRegistryEntry(entry());
    removeRegistryEntrySync(4966, DEAD_PID);
    expect(await listRegistryEntries()).toHaveLength(1);
    removeRegistryEntrySync(4966, process.pid);
    expect(await listRegistryEntries()).toEqual([]);
    removeRegistryEntrySync(4966, process.pid); // missing file: no throw
  });

  it('reports a group-readable file as a problem', async () => {
    const file = await writeRegistryEntry(entry());
    await fs.chmod(file, 0o640);
    const [listed] = await listRegistryEntries();
    expect(listed?.entry).toBeNull();
    expect(listed?.problem).toMatch(/readable by group or others/);
  });

  it('reports invalid files and ignores unrelated names', async () => {
    await fs.mkdir(registryDir(), { recursive: true, mode: 0o700 });
    await fs.writeFile(join(registryDir(), '5000.json'), 'not json', { mode: 0o600 });
    await fs.writeFile(join(registryDir(), 'notes.txt'), 'x', { mode: 0o600 });
    const listed = await listRegistryEntries();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.problem).toBe('unreadable or invalid');
  });

  it('detects dead pids and cleans them up', async () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(DEAD_PID)).toBe(false);
    expect(isPidAlive(0)).toBe(false);
    await writeRegistryEntry(entry());
    await writeRegistryEntry(entry({ port: 4967, pid: DEAD_PID }));
    expect(await removeDeadEntries()).toBe(1);
    expect((await listRegistryEntries()).map((l) => l.entry?.port)).toEqual([4966]);
  });
});
