/**
 * difit fork (claude replies): how the `difit mcp` bridge finds the difit
 * servers of its repository (design §7, R7.2–R7.4, R9.5).
 *
 * The registry directory (`~/.difit/state/servers`) is watched with `fs.watch`
 * plus a 2 s poll, because `fs.watch` can miss events. Every scan re-lists the
 * entries and diffs them against the known set: a new live entry for our
 * repository (or our pinned port) is added, a removed or dead one is dropped.
 */
import { execFile } from 'node:child_process';
import { promises as fs, watch, type FSWatcher } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import {
  checkHealth as defaultCheckHealth,
  isPidAlive as defaultIsPidAlive,
  listRegistryEntries as defaultListEntries,
  registryDir as defaultRegistryDir,
  type ListedRegistryEntry,
} from '../../server/claude-replies/registry.js';
import type { RegistryEntry } from '../../types/claudeReplies.js';

const execFileAsync = promisify(execFile);

const DISCOVERY_POLL_MS = 2_000;
const WATCH_DEBOUNCE_MS = 50;
const HEALTH_TIMEOUT_MS = 3_000;

async function realpathOr(path: string): Promise<string> {
  return fs.realpath(path).catch(() => resolve(path));
}

/** `git rev-parse --show-toplevel` from `dir`, through realpath; the dir itself outside git. */
async function toplevel(dir: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd: dir,
      timeout: 5_000,
    });
    const top = stdout.trim();
    if (top) return realpathOr(top);
  } catch {
    // Not a repository (or no git): fall back to the directory.
  }
  return realpathOr(dir);
}

/**
 * The bridge's repository: `--repo`, else `CLAUDE_PROJECT_DIR` (what Claude
 * Code sets for MCP servers), else the cwd; each through the git toplevel and
 * realpath, so linked worktrees stay separate.
 */
export function resolveBridgeRepo(opts: {
  repo?: string | undefined;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
}): Promise<string> {
  const env = opts.env ?? process.env;
  const dir = opts.repo?.trim() || env.CLAUDE_PROJECT_DIR?.trim() || opts.cwd || process.cwd();
  return toplevel(resolve(opts.cwd ?? process.cwd(), dir));
}

/** Identity of a registry entry: a restarted server on the same port is a new entry. */
export function entryKey(entry: Pick<RegistryEntry, 'port' | 'pid' | 'startedAt'>): string {
  return `${entry.port}:${entry.pid}:${entry.startedAt}`;
}

interface DiscoveryHandle {
  close(): void;
}

export interface DiscoveryOptions {
  repoRoot: string;
  /** `--port`: attach to this server only, whatever its repository. */
  port?: number | undefined;
  /** A new live entry: start a link. */
  onAdd: (entry: RegistryEntry, key: string) => DiscoveryHandle;
  log?: (message: string) => void;
  pollMs?: number;
  // Injection points for tests.
  registryDir?: () => string;
  listEntries?: () => Promise<ListedRegistryEntry[]>;
  isPidAlive?: (pid: number) => boolean;
  checkHealth?: (entry: RegistryEntry) => Promise<boolean>;
}

export interface Discovery {
  start(): Promise<void>;
  /** Runs one scan now (also used by tests); concurrent calls share one pass. */
  scan(): Promise<void>;
  /** A link gave up for good (401): drop it and ignore its entry until the file changes. */
  markDead(key: string): void;
  /** Keys of the entries that currently have a link. */
  keys(): string[];
  close(): void;
}

export function createDiscovery(opts: DiscoveryOptions): Discovery {
  const log = opts.log ?? (() => {});
  const listEntries = opts.listEntries ?? defaultListEntries;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  // 3 s: a cold bridge process and a server busy with its first diff can exceed 1 s.
  const checkHealth =
    opts.checkHealth ?? ((entry: RegistryEntry) => defaultCheckHealth(entry, HEALTH_TIMEOUT_MS));
  const dirOf = opts.registryDir ?? defaultRegistryDir;
  const pollMs = opts.pollMs ?? DISCOVERY_POLL_MS;

  const links = new Map<string, { entry: RegistryEntry; handle: DiscoveryHandle }>();
  /** Entries a link gave up on; forgotten once their file no longer names them. */
  const dead = new Set<string>();
  /** Log each problem once per file, not on every poll. */
  const reported = new Map<string, string>();
  const rootCache = new Map<string, string>();

  let watcher: FSWatcher | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let debounceTimer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  let again = false;
  let closed = false;

  const report = (file: string, problem: string) => {
    if (reported.get(file) === problem) return;
    reported.set(file, problem);
    log(`registry: skipping ${file} (${problem})`);
  };

  const sameRepo = async (entry: RegistryEntry): Promise<boolean> => {
    let root = rootCache.get(entry.repoRoot);
    if (root === undefined) {
      root = await realpathOr(entry.repoRoot);
      rootCache.set(entry.repoRoot, root);
    }
    return root === opts.repoRoot;
  };

  const wanted = (entry: RegistryEntry): Promise<boolean> | boolean =>
    opts.port !== undefined ? entry.port === opts.port : sameRepo(entry);

  const drop = (key: string, reason: string) => {
    const link = links.get(key);
    if (!link) return;
    links.delete(key);
    log(`server localhost:${link.entry.port}: link closed (${reason})`);
    link.handle.close();
  };

  const scanOnce = async () => {
    const listed = await listEntries();
    const present = new Set<string>();
    for (const { entry, file, problem } of listed) {
      if (problem || !entry) {
        report(file, problem ?? 'unreadable');
        continue;
      }
      if (!(await wanted(entry))) continue;
      const key = entryKey(entry);
      if (!isPidAlive(entry.pid)) {
        report(file, `pid ${entry.pid} is not running`);
        continue;
      }
      present.add(key);
      if (links.has(key) || dead.has(key)) continue;
      if (!(await checkHealth(entry))) {
        report(file, 'health check failed');
        continue;
      }
      reported.delete(file);
      if (closed || links.has(key)) continue;
      log(`server localhost:${entry.port} found (${entry.repoRoot})`);
      links.set(key, { entry, handle: opts.onAdd(entry, key) });
    }
    for (const key of [...links.keys()]) {
      if (!present.has(key)) drop(key, 'server gone');
    }
    for (const key of [...dead]) {
      if (!present.has(key)) dead.delete(key);
    }
  };

  const scan = (): Promise<void> => {
    if (closed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      try {
        do {
          again = false;
          await scanOnce();
        } while (again && !closed);
      } catch (error) {
        log(`registry scan failed: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        running = null;
      }
    })();
    return running;
  };

  const scheduleScan = () => {
    if (debounceTimer || closed) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void scan();
    }, WATCH_DEBOUNCE_MS);
    debounceTimer.unref();
  };

  return {
    async start() {
      const dir = dirOf();
      // Created if missing, so the watch can start before any server ran.
      await fs.mkdir(dir, { recursive: true, mode: 0o700 }).catch(() => {});
      try {
        watcher = watch(dir, { persistent: false }, scheduleScan);
        watcher.on('error', () => {
          watcher?.close();
          watcher = null;
        });
      } catch (error) {
        log(`registry: fs.watch unavailable (${(error as Error).message}); polling only`);
      }
      pollTimer = setInterval(() => void scan(), pollMs);
      pollTimer.unref();
      await scan();
    },
    scan,
    markDead(key) {
      if (closed) return;
      dead.add(key);
      drop(key, 'bridge token refused');
    },
    keys: () => [...links.keys()],
    close() {
      closed = true;
      watcher?.close();
      watcher = null;
      if (pollTimer) clearInterval(pollTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      pollTimer = debounceTimer = null;
      for (const key of [...links.keys()]) drop(key, 'bridge stopping');
    },
  };
}
