// difit fork (diff stats): file classification, folder grouping and aggregation.

import type { DiffFile } from '../../types/diff';
import type { ContentSize, FileSizeStats } from '../../types/diffStats';

import { matchesAnchoredPathPattern, matchesAutoViewedPattern } from './autoViewedPatterns';

export interface StatsFileType {
  id: string;
  label: string;
  patterns: string[];
}

export interface StatsSettings {
  /** Ordered: a file belongs to the first type with a matching pattern. */
  fileTypes: StatsFileType[];
  /** Folder patterns; a `*` segment yields one group per matching folder. */
  folders: string[];
}

export const OTHER_FILE_TYPE_ID = 'other';
const OTHER_FILE_TYPE_LABEL = 'Other';
export const UNGROUPED_FOLDER_KEY = '';
const UNGROUPED_FOLDER_LABEL = 'Elsewhere';

export const DEFAULT_STATS_SETTINGS: StatsSettings = {
  fileTypes: [
    {
      id: 'spec',
      label: 'Spec',
      patterns: [
        '*.spec.*',
        '*.test.*',
        '*.e2e.*',
        '**/__tests__/**',
        '**/__mocks__/**',
        '*.stories.*',
      ],
    },
    {
      id: 'code',
      label: 'Code',
      patterns: [
        '*.ts',
        '*.tsx',
        '*.mts',
        '*.cts',
        '*.js',
        '*.jsx',
        '*.mjs',
        '*.cjs',
        '*.vue',
        '*.svelte',
        '*.css',
        '*.scss',
      ],
    },
    { id: 'doc', label: 'Doc', patterns: ['*.md', '*.mdx', '*.txt', 'docs/**'] },
  ],
  folders: ['packages/*', 'apps/*', 'tools'],
};

// ---------------------------------------------------------------------------
// Settings normalisation (values come from localStorage / ~/.difit/config.json)

function normalizePatternList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const unique = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) unique.add(trimmed);
  }
  return [...unique];
}

export function normalizeStatsSettings(raw: unknown): StatsSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return DEFAULT_STATS_SETTINGS;
  }
  const candidate = raw as { fileTypes?: unknown; folders?: unknown };

  const fileTypes: StatsFileType[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(candidate.fileTypes)) {
    for (const entry of candidate.fileTypes as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const { id, label, patterns } = entry as {
        id?: unknown;
        label?: unknown;
        patterns?: unknown;
      };
      if (typeof id !== 'string' || !id || id === OTHER_FILE_TYPE_ID || seenIds.has(id)) continue;
      seenIds.add(id);
      fileTypes.push({
        id,
        label: typeof label === 'string' ? label : '',
        patterns: normalizePatternList(patterns),
      });
    }
  }

  return {
    fileTypes: Array.isArray(candidate.fileTypes) ? fileTypes : DEFAULT_STATS_SETTINGS.fileTypes,
    folders: Array.isArray(candidate.folders)
      ? normalizePatternList(candidate.folders)
      : DEFAULT_STATS_SETTINGS.folders,
  };
}

export function parsePatternInput(input: string): string[] {
  return normalizePatternList(input.split(/[\r\n,]+/));
}

export function formatPatternInput(patterns: string[]): string {
  return patterns.join('\n');
}

// ---------------------------------------------------------------------------
// Classification

function getFileTypeLabel(fileType: StatsFileType): string {
  return fileType.label.trim() || fileType.id;
}

export function classifyFileType(filePath: string, fileTypes: StatsFileType[]): string {
  const match = fileTypes.find((fileType) =>
    fileType.patterns.some((pattern) => matchesAutoViewedPattern(filePath, pattern)),
  );
  return match?.id ?? OTHER_FILE_TYPE_ID;
}

function splitSegments(value: string): string[] {
  return value
    .replaceAll('\\', '/')
    .replace(/^\.\/+/, '')
    .split('/')
    .filter((segment) => segment.length > 0);
}

/**
 * Returns the folder group of a file: the shortest leading folder of its path
 * matched by the first matching pattern (`packages/*` → `packages/site`), or
 * {@link UNGROUPED_FOLDER_KEY} when no pattern matches. Patterns are anchored
 * at the repository root.
 */
export function resolveFolderGroup(filePath: string, folderPatterns: string[]): string {
  // The last segment is the file name; folders only match directories.
  const directorySegments = splitSegments(filePath).slice(0, -1);

  for (const pattern of folderPatterns) {
    for (let length = 1; length <= directorySegments.length; length += 1) {
      const prefix = directorySegments.slice(0, length).join('/');
      if (matchesAnchoredPathPattern(prefix, pattern)) {
        return prefix;
      }
    }
  }
  return UNGROUPED_FOLDER_KEY;
}

// ---------------------------------------------------------------------------
// Aggregation

export interface SizeTotals {
  old: number;
  new: number;
  /** Sum of the growth of the files that got bigger. */
  gained: number;
  /** Sum of the shrinkage of the files that got smaller (positive number). */
  lost: number;
}

export interface StatsTotals {
  files: number;
  additions: number;
  deletions: number;
  charsAdded: number;
  charsRemoved: number;
  bytes: SizeTotals;
  gzip: SizeTotals;
  /** Only files that can be minified on the sides they exist on. */
  minGzip: SizeTotals;
  minifiableFiles: number;
}

export interface FileStatsEntry {
  file: DiffFile;
  fileType: string;
  folder: string;
  charsAdded: number;
  charsRemoved: number;
  size: FileSizeStats | undefined;
}

export function countCharChanges(file: DiffFile): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const chunk of file.chunks) {
    for (const line of chunk.lines) {
      if (line.type === 'add') {
        added += line.content.length;
      } else if (line.type === 'delete' || line.type === 'remove') {
        removed += line.content.length;
      }
    }
  }
  return { added, removed };
}

export function buildFileStatsEntries(
  files: DiffFile[],
  settings: StatsSettings,
  sizes: Map<string, FileSizeStats> | null,
): FileStatsEntry[] {
  return files.map((file) => {
    const chars = countCharChanges(file);
    return {
      file,
      fileType: classifyFileType(file.path, settings.fileTypes),
      folder: resolveFolderGroup(file.path, settings.folders),
      charsAdded: chars.added,
      charsRemoved: chars.removed,
      size: sizes?.get(file.path),
    };
  });
}

function hasMinSize(size: ContentSize | null): boolean {
  return size === null || size.minGzip !== null;
}

function emptySizeTotals(): SizeTotals {
  return { old: 0, new: 0, gained: 0, lost: 0 };
}

function addSize(totals: SizeTotals, oldValue: number, newValue: number): void {
  totals.old += oldValue;
  totals.new += newValue;
  const delta = newValue - oldValue;
  if (delta > 0) totals.gained += delta;
  else totals.lost -= delta;
}

function emptyTotals(): StatsTotals {
  return {
    files: 0,
    additions: 0,
    deletions: 0,
    charsAdded: 0,
    charsRemoved: 0,
    bytes: emptySizeTotals(),
    gzip: emptySizeTotals(),
    minGzip: emptySizeTotals(),
    minifiableFiles: 0,
  };
}

export function sumEntries(entries: FileStatsEntry[]): StatsTotals {
  const totals = emptyTotals();
  for (const entry of entries) {
    totals.files += 1;
    totals.additions += entry.file.additions;
    totals.deletions += entry.file.deletions;
    totals.charsAdded += entry.charsAdded;
    totals.charsRemoved += entry.charsRemoved;

    const size = entry.size;
    if (!size) continue;
    addSize(totals.bytes, size.old?.bytes ?? 0, size.new?.bytes ?? 0);
    addSize(totals.gzip, size.old?.gzip ?? 0, size.new?.gzip ?? 0);
    if ((size.old || size.new) && hasMinSize(size.old) && hasMinSize(size.new)) {
      addSize(totals.minGzip, size.old?.minGzip ?? 0, size.new?.minGzip ?? 0);
      totals.minifiableFiles += 1;
    }
  }
  return totals;
}

export interface StatsGroup {
  key: string;
  label: string;
  totals: StatsTotals;
}

export function groupEntries(
  entries: FileStatsEntry[],
  by: 'fileType' | 'folder',
  settings: StatsSettings,
): StatsGroup[] {
  const buckets = new Map<string, FileStatsEntry[]>();
  for (const entry of entries) {
    const key = by === 'fileType' ? entry.fileType : entry.folder;
    const bucket = buckets.get(key);
    if (bucket) bucket.push(entry);
    else buckets.set(key, [entry]);
  }

  if (by === 'fileType') {
    const order = [...settings.fileTypes.map((fileType) => fileType.id), OTHER_FILE_TYPE_ID];
    return order
      .filter((id) => buckets.has(id))
      .map((id) => ({
        key: id,
        label: getFileTypeLabelById(id, settings),
        totals: sumEntries(buckets.get(id) ?? []),
      }));
  }

  return [...buckets.entries()]
    .map(([key, bucket]) => ({ key, label: getFolderLabel(key), totals: sumEntries(bucket) }))
    .sort((a, b) => {
      // Ungrouped files last, the rest alphabetically.
      if (a.key === UNGROUPED_FOLDER_KEY) return 1;
      if (b.key === UNGROUPED_FOLDER_KEY) return -1;
      return a.key.localeCompare(b.key);
    });
}

export function getFileTypeLabelById(id: string, settings: StatsSettings): string {
  const fileType = settings.fileTypes.find((candidate) => candidate.id === id);
  return fileType ? getFileTypeLabel(fileType) : OTHER_FILE_TYPE_LABEL;
}

export function getFolderLabel(key: string): string {
  return key === UNGROUPED_FOLDER_KEY ? UNGROUPED_FOLDER_LABEL : `${key}/`;
}

// ---------------------------------------------------------------------------
// Formatting

export function formatBytes(bytes: number): string {
  const absolute = Math.abs(bytes);
  if (absolute < 1000) return `${bytes} B`;
  if (absolute < 1_000_000) return `${(bytes / 1000).toFixed(absolute < 10_000 ? 2 : 1)} kB`;
  return `${(bytes / 1_000_000).toFixed(2)} MB`;
}

export function formatPercentChange(oldValue: number, newValue: number): string | null {
  if (oldValue === 0) return null;
  const percent = ((newValue - oldValue) / oldValue) * 100;
  if (Math.abs(percent) < 0.05) return '±0%';
  return `${percent > 0 ? '+' : '−'}${Math.abs(percent).toFixed(1)}%`;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}
