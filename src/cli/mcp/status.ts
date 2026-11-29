/**
 * difit fork (claude replies): `difit mcp status [--json]` (design §10, R11.3).
 *
 * One line per registry entry, live or stale with the reason, and for each
 * live server the bridge clients from `GET /api/claude/health`. The bridge
 * token never leaves this process: it isn't printed, not even with `--json`.
 */
import { homedir } from 'node:os';

import {
  fetchHealth as defaultFetchHealth,
  isPidAlive as defaultIsPidAlive,
  listRegistryEntries as defaultListEntries,
  registryDir,
  type HealthResult,
  type ListedRegistryEntry,
} from '../../server/claude-replies/registry.js';
import type { ClaudeBridgeInfo, RegistryEntry } from '../../types/claudeReplies.js';

const HEALTH_TIMEOUT_MS = 2_000;

interface StatusBridge {
  kind: ClaudeBridgeInfo['kind'];
  label: string;
  connectedAt: string;
  active: boolean;
}

export interface StatusEntry {
  file: string;
  state: 'live' | 'stale' | 'invalid';
  /** Why the entry is stale or invalid; null when live. */
  reason: string | null;
  port: number | null;
  pid: number | null;
  repoRoot: string | null;
  startedAt: string | null;
  difitVersion: string | null;
  bridges: StatusBridge[];
}

export interface StatusDeps {
  listEntries?: () => Promise<ListedRegistryEntry[]>;
  isPidAlive?: (pid: number) => boolean;
  fetchHealth?: (entry: RegistryEntry, timeoutMs: number) => Promise<HealthResult>;
  home?: string;
  out?: (line: string) => void;
}

async function collectStatus(deps: StatusDeps = {}): Promise<StatusEntry[]> {
  const listEntries = deps.listEntries ?? defaultListEntries;
  const isPidAlive = deps.isPidAlive ?? defaultIsPidAlive;
  const fetchHealth = deps.fetchHealth ?? defaultFetchHealth;

  return Promise.all(
    (await listEntries()).map(async ({ entry, file, problem }): Promise<StatusEntry> => {
      if (!entry) {
        return {
          file,
          state: 'invalid',
          reason: problem ?? 'unreadable or invalid',
          port: null,
          pid: null,
          repoRoot: null,
          startedAt: null,
          difitVersion: null,
          bridges: [],
        };
      }
      const base = {
        file,
        port: entry.port,
        pid: entry.pid,
        repoRoot: entry.repoRoot,
        startedAt: entry.startedAt,
        difitVersion: entry.difitVersion,
      };
      if (!isPidAlive(entry.pid)) {
        return { ...base, state: 'stale', reason: 'pid dead', bridges: [] };
      }
      const health = await fetchHealth(entry, HEALTH_TIMEOUT_MS);
      if (!health.ok) return { ...base, state: 'stale', reason: health.reason, bridges: [] };
      return {
        ...base,
        state: 'live',
        reason: null,
        bridges: health.health.bridges.map(({ kind, label, connectedAt, active }) => ({
          kind,
          label,
          connectedAt,
          active,
        })),
      };
    }),
  );
}

function shortenHome(path: string, home: string): string {
  return home && (path === home || path.startsWith(`${home}/`))
    ? `~${path.slice(home.length)}`
    : path;
}

/** `4966  live  ~/tools/difit  pid 41233  bridges: mcp ~/tools/difit · 1a2b3c4d (active)` */
export function formatStatusLine(entry: StatusEntry, home: string): string {
  if (entry.state === 'invalid') return `${entry.file}  invalid (${entry.reason})`;
  const head = [
    String(entry.port),
    entry.state === 'live' ? 'live' : `stale (${entry.reason})`,
    shortenHome(entry.repoRoot ?? '', home),
    `pid ${entry.pid}`,
  ].join('  ');
  if (entry.state !== 'live') return head;
  const bridges = entry.bridges.length
    ? entry.bridges
        .map((b) => `${b.kind} ${b.label} (${b.active ? 'active' : 'standby'})`)
        .join(', ')
    : 'none';
  return `${head}  bridges: ${bridges}`;
}

export async function runMcpStatus(
  opts: { json?: boolean },
  deps: StatusDeps = {},
): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const entries = await collectStatus(deps);
  if (opts.json) {
    out(JSON.stringify({ registry: registryDir(), entries }, null, 2));
    return 0;
  }
  if (entries.length === 0) {
    out(`no difit server is registered (${registryDir()})`);
    return 0;
  }
  const home = deps.home ?? homedir();
  for (const entry of entries) out(formatStatusLine(entry, home));
  return 0;
}
