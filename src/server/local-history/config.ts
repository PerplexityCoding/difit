import { tryRunGit } from './git-exec.js';
import type { RepoContext } from './repo-context.js';

export interface SnapshotConfig {
  /** difit.snapshot.enabled: automatic (hook) snapshots are opt-in per repository. */
  enabled: boolean;
  /** difit.snapshot.maxPerHead */
  maxPerHead: number;
  /** difit.snapshot.maxStaleGroups (0 deletes stale groups as soon as HEAD moves) */
  maxStaleGroups: number;
  /** difit.snapshot.staleTtl ("7d", "24h", "30m", "0") */
  staleTtlMs: number;
  /** difit.snapshot.maxUntrackedFiles */
  maxUntrackedFiles: number;
  /** difit.snapshot.maxFileSize ("5m", "512k", bytes) */
  maxFileSize: number;
  /** difit.snapshot.exclude (multi-valued pathspecs) */
  exclude: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_SNAPSHOT_CONFIG: Readonly<SnapshotConfig> = Object.freeze({
  enabled: false,
  maxPerHead: 50,
  maxStaleGroups: 2,
  staleTtlMs: 7 * DAY_MS,
  maxUntrackedFiles: 5000,
  maxFileSize: 5 * 1024 * 1024,
  exclude: [],
});

const DURATION_UNITS_MS: Record<string, number> = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: DAY_MS,
  w: 7 * DAY_MS,
};

/** Parses "7d", "24h", "30m", "45s", "2w" or "0" into milliseconds. A unit is required except for 0. */
export function parseDuration(value: string): number | null {
  const trimmed = value.trim().toLowerCase();
  if (/^0+$/.test(trimmed)) return 0;
  const match = /^(\d+)\s*([smhdw])$/.exec(trimmed);
  if (!match) return null;
  const unit = DURATION_UNITS_MS[match[2] ?? ''];
  return unit === undefined ? null : Number(match[1]) * unit;
}

const SIZE_UNITS: Record<string, number> = { '': 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/** Parses git-style sizes: "5m", "512k", "1g" (binary multiples) or plain bytes. */
export function parseSize(value: string): number | null {
  const match = /^(\d+)\s*([kmg]?)(?:i?b)?$/.exec(value.trim().toLowerCase());
  if (!match) return null;
  const unit = SIZE_UNITS[match[2] ?? ''];
  return unit === undefined ? null : Number(match[1]) * unit;
}

/** Parses git booleans (true/yes/on/1, false/no/off/0; a bare key means true). */
export function parseGitBoolean(value: string | null): boolean | null {
  if (value === null) return true;
  const normalized = value.trim().toLowerCase();
  if (['true', 'yes', 'on', '1'].includes(normalized)) return true;
  if (['false', 'no', 'off', '0', ''].includes(normalized)) return false;
  return null;
}

function parseCount(min: number): (value: string) => number | null {
  return (value) => {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= min ? parsed : null;
  };
}

type ScalarKey = Exclude<keyof SnapshotConfig, 'exclude'>;
type ValueParser = (value: string | null) => number | boolean | null;

/** A bare key (no `= value`) is only meaningful for booleans. */
const requireValue =
  (parse: (value: string) => number | null): ValueParser =>
  (value) =>
    value === null ? null : parse(value);

const SCALAR_PARSERS: Record<string, { field: ScalarKey; parse: ValueParser }> = {
  enabled: { field: 'enabled', parse: parseGitBoolean },
  maxperhead: { field: 'maxPerHead', parse: requireValue(parseCount(1)) },
  maxstalegroups: { field: 'maxStaleGroups', parse: requireValue(parseCount(0)) },
  stalettl: { field: 'staleTtlMs', parse: requireValue(parseDuration) },
  maxuntrackedfiles: { field: 'maxUntrackedFiles', parse: requireValue(parseCount(0)) },
  maxfilesize: { field: 'maxFileSize', parse: requireValue(parseSize) },
};

const KEY_PREFIX = 'difit.snapshot.';

/**
 * Parses `git config -z --get-regexp` output: records are NUL-terminated,
 * `key\nvalue`, or just `key` for a value-less boolean entry.
 */
export function parseConfigEntries(output: string): Array<{ key: string; value: string | null }> {
  return output
    .split('\0')
    .filter((record) => record.length > 0)
    .map((record) => {
      const newline = record.indexOf('\n');
      return newline === -1
        ? { key: record, value: null }
        : { key: record.slice(0, newline), value: record.slice(newline + 1) };
    });
}

export function buildSnapshotConfig(
  entries: Array<{ key: string; value: string | null }>,
  onWarning: (message: string) => void = () => {},
): SnapshotConfig {
  const config: SnapshotConfig = { ...DEFAULT_SNAPSHOT_CONFIG, exclude: [] };
  for (const { key, value } of entries) {
    // git prints section and variable names lower-cased.
    const name = key.toLowerCase().startsWith(KEY_PREFIX)
      ? key.slice(KEY_PREFIX.length).toLowerCase()
      : null;
    if (name === null) continue;

    if (name === 'exclude') {
      if (value !== null && value.trim() !== '') config.exclude.push(value);
      continue;
    }

    const spec = SCALAR_PARSERS[name];
    if (!spec) {
      onWarning(`difit: ignoring unknown config key ${key}`);
      continue;
    }
    const parsed = spec.parse(value);
    if (parsed === null) {
      const fallback = DEFAULT_SNAPSHOT_CONFIG[spec.field];
      onWarning(
        `difit: invalid value ${JSON.stringify(value ?? '')} for ${key}; using the default (${String(fallback)})`,
      );
      // Last entry wins (git semantics), so an invalid override resets to the default.
      Object.assign(config, { [spec.field]: fallback });
      continue;
    }
    Object.assign(config, { [spec.field]: parsed });
  }
  return config;
}

/** Reads `difit.snapshot.*` from the repository's effective git config, with defaults. */
export async function readSnapshotConfig(
  ctx: Pick<RepoContext, 'toplevel'>,
  options: { onWarning?: (message: string) => void } = {},
): Promise<SnapshotConfig> {
  // Exit status 1 means "no matching key": all defaults.
  const output = await tryRunGit(['config', '-z', '--get-regexp', '^difit\\.snapshot\\.'], {
    cwd: ctx.toplevel,
    trim: false,
  });
  return buildSnapshotConfig(
    output === null ? [] : parseConfigEntries(output),
    options.onWarning ?? ((message) => console.warn(message)),
  );
}
