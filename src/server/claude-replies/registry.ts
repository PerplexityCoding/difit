/**
 * difit fork (claude replies): one file per running difit server,
 * `~/.difit/state/servers/<port>.json` (0600 in a 0700 directory), which the
 * `difit mcp` bridge reads to find servers for its repository (design §5).
 */
import { randomBytes } from 'node:crypto';
import { promises as fs, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { getDifitStateDir } from '../../cli/hook-input.js';
import type { ClaudeHealthResponse, RegistryEntry } from '../../types/claudeReplies.js';

const FILE_PATTERN = /^\d+\.json$/;

export function registryDir(): string {
  return join(getDifitStateDir(), 'servers');
}

async function ensureRegistryDir(): Promise<string> {
  const dir = registryDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  // mkdir's mode doesn't apply to a directory that already existed.
  await fs.chmod(dir, 0o700);
  return dir;
}

export function registryFile(port: number): string {
  return join(registryDir(), `${port}.json`);
}

/** Atomic write (temp file + rename), mode 0600. */
export async function writeRegistryEntry(entry: RegistryEntry): Promise<string> {
  const dir = await ensureRegistryDir();
  const target = join(dir, `${entry.port}.json`);
  const temp = join(dir, `.${entry.port}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(temp, `${JSON.stringify(entry, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, target);
  } catch (error) {
    await fs.rm(temp, { force: true });
    throw error;
  }
  return target;
}

function parseEntry(text: string): RegistryEntry | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const e = value as Partial<RegistryEntry>;
  if (
    e.version !== 1 ||
    typeof e.port !== 'number' ||
    typeof e.address !== 'string' ||
    typeof e.pid !== 'number' ||
    typeof e.repoRoot !== 'string' ||
    typeof e.bridgeToken !== 'string' ||
    typeof e.startedAt !== 'string'
  ) {
    return null;
  }
  return {
    version: 1,
    port: e.port,
    address: e.address,
    pid: e.pid,
    repoRoot: e.repoRoot,
    worktreeId: typeof e.worktreeId === 'string' ? e.worktreeId : null,
    bridgeToken: e.bridgeToken,
    startedAt: e.startedAt,
    difitVersion: typeof e.difitVersion === 'string' ? e.difitVersion : 'unknown',
  };
}

async function readEntryFile(file: string): Promise<RegistryEntry | null> {
  try {
    return parseEntry(await fs.readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/** Removes the file only if it still names `pid`, so a newer server on the same port keeps its own. */
export async function removeRegistryEntry(port: number, pid: number): Promise<boolean> {
  const file = registryFile(port);
  const entry = await readEntryFile(file);
  if (!entry || entry.pid !== pid) return false;
  await fs.rm(file, { force: true });
  return true;
}

/** Synchronous variant for `process.on('exit')`, where async work never runs. */
export function removeRegistryEntrySync(port: number, pid: number): void {
  const file = registryFile(port);
  try {
    if (parseEntry(readFileSync(file, 'utf8'))?.pid === pid) unlinkSync(file);
  } catch {
    // Missing or unreadable: nothing to remove.
  }
}

export interface ListedRegistryEntry {
  entry: RegistryEntry | null;
  file: string;
  /** Why the entry can't be used (ownership, mode, unreadable); null when usable. */
  problem: string | null;
}

export async function listRegistryEntries(): Promise<ListedRegistryEntry[]> {
  const dir = registryDir();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const results: ListedRegistryEntry[] = [];
  for (const name of names.filter((n) => FILE_PATTERN.test(n)).sort()) {
    const file = join(dir, name);
    let stat;
    try {
      stat = await fs.lstat(file);
    } catch {
      continue;
    }
    if (!stat.isFile()) {
      results.push({ entry: null, file, problem: 'not a regular file' });
      continue;
    }
    if (uid !== null && stat.uid !== uid) {
      results.push({ entry: null, file, problem: `owned by uid ${stat.uid}, not ${uid}` });
      continue;
    }
    if ((stat.mode & 0o077) !== 0) {
      results.push({
        entry: null,
        file,
        problem: `mode ${(stat.mode & 0o777).toString(8)} is readable by group or others`,
      });
      continue;
    }
    const entry = await readEntryFile(file);
    results.push({ entry, file, problem: entry ? null : 'unreadable or invalid' });
  }
  return results;
}

/** `kill(pid, 0)`: EPERM means the process exists but isn't ours. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Deletes entries whose pid is dead (cheap cleanup after a crash). Returns how many. */
export async function removeDeadEntries(): Promise<number> {
  let removed = 0;
  for (const { entry, file } of await listRegistryEntries()) {
    if (entry && !isPidAlive(entry.pid)) {
      await fs.rm(file, { force: true });
      removed++;
    }
  }
  return removed;
}

/** URL host part for an address from `server.address()`. */
function hostForAddress(address: string): string {
  if (address === '::' || address === '0.0.0.0' || address === '') return '127.0.0.1';
  return address.includes(':') ? `[${address}]` : address;
}

export function entryBaseUrl(entry: Pick<RegistryEntry, 'address' | 'port'>): string {
  return `http://${hostForAddress(entry.address)}:${entry.port}`;
}

/**
 * True when `GET /api/claude/health` answers with the entry's pid, port and
 * root (another pid or root means the port was reused: stale).
 */
export async function checkHealth(entry: RegistryEntry, timeoutMs = 1000): Promise<boolean> {
  return (await fetchHealth(entry, timeoutMs)).ok;
}

export type HealthResult =
  | { ok: true; health: ClaudeHealthResponse }
  | { ok: false; reason: string };

/** `GET /api/claude/health` with the reason it failed, for `difit mcp status`. */
export async function fetchHealth(entry: RegistryEntry, timeoutMs = 1000): Promise<HealthResult> {
  let res: Response;
  try {
    res = await fetch(`${entryBaseUrl(entry)}/api/claude/health`, {
      headers: { authorization: `Bearer ${entry.bridgeToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return { ok: false, reason: 'no answer' };
  }
  if (res.status === 401) return { ok: false, reason: 'token rejected (port reused?)' };
  if (!res.ok) return { ok: false, reason: `health answered ${res.status}` };
  let body: Partial<ClaudeHealthResponse>;
  try {
    body = (await res.json()) as Partial<ClaudeHealthResponse>;
  } catch {
    return { ok: false, reason: 'invalid health answer' };
  }
  if (body.ok !== true || body.pid !== entry.pid || body.repoRoot !== entry.repoRoot) {
    return { ok: false, reason: 'port reused by another server' };
  }
  return {
    ok: true,
    health: {
      ok: true,
      pid: body.pid,
      port: typeof body.port === 'number' ? body.port : entry.port,
      repoRoot: body.repoRoot,
      bridges: Array.isArray(body.bridges) ? body.bridges : [],
    },
  };
}
