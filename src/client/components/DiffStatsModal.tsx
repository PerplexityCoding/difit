// difit fork (diff stats): the modal opened from the "+N -M" totals of the file list.

import { BarChart3, Settings, X } from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useHotkeys, useHotkeysContext } from 'react-hotkeys-hook';

import type { DiffFile } from '../../types/diff';
import type { FileSizeStats, SizeStatsResponse } from '../../types/diffStats';
import {
  buildFileStatsEntries,
  formatBytes,
  formatCount,
  formatPercentChange,
  getFileTypeLabelById,
  getFolderLabel,
  groupEntries,
  OTHER_FILE_TYPE_ID,
  sumEntries,
  type FileStatsEntry,
  type SizeTotals,
  type StatsSettings,
  type StatsTotals,
} from '../utils/diffStats';

import { NetChange } from './NetChange';

const ALL = '__all__';

type Breakdown = 'fileType' | 'folder' | 'file';

const BREAKDOWNS: { id: Breakdown; label: string }[] = [
  { id: 'fileType', label: 'By type' },
  { id: 'folder', label: 'By folder' },
  { id: 'file', label: 'By file' },
];

type SizeState =
  | { status: 'unavailable' }
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; response: SizeStatsResponse };

interface DiffStatsModalProps {
  isOpen: boolean;
  onClose: () => void;
  files: DiffFile[];
  settings: StatsSettings;
  /** Query string for `/api/size-stats`; `null` when sizes cannot be computed (stdin diff). */
  sizeStatsQuery: string | null;
  /** Changes whenever the diff is refetched, so sizes are recomputed. */
  reloadKey: number;
  onNavigateToFile: (path: string) => void;
  onConfigure: () => void;
}

function useSizeStats(isOpen: boolean, query: string | null, reloadKey: number): SizeState {
  const [state, setState] = useState<SizeState>({ status: 'loading' });

  useEffect(() => {
    if (!isOpen) return undefined;
    if (query === null) {
      setState({ status: 'unavailable' });
      return undefined;
    }

    const controller = new AbortController();
    setState({ status: 'loading' });
    void (async () => {
      try {
        const response = await fetch(`/api/size-stats?${query}`, { signal: controller.signal });
        if (response.status === 404) {
          // The page is served from a rebuilt dist/ while the server process predates the API.
          setState({
            status: 'error',
            message:
              'The running difit server does not know size stats yet (it was started before this feature was built). Restart difit to see sizes.',
          });
          return;
        }
        if (!response.ok) {
          const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
          const detail = typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`;
          throw new Error(detail);
        }
        const data = (await response.json()) as SizeStatsResponse;
        setState({ status: 'ready', response: data });
      } catch (error) {
        if (controller.signal.aborted) return;
        const detail = error instanceof Error ? error.message : String(error);
        setState({ status: 'error', message: `Could not compute file sizes (${detail}).` });
      }
    })();
    return () => controller.abort();
  }, [isOpen, query, reloadKey]);

  return state;
}

function SizeChange({
  totals,
  showBreakdown = true,
}: {
  totals: SizeTotals;
  showBreakdown?: boolean;
}) {
  return (
    <NetChange
      added={totals.gained}
      removed={totals.lost}
      format={formatBytes}
      showBreakdown={showBreakdown}
    />
  );
}

function Pending() {
  return (
    <span
      aria-label="Loading"
      className="inline-block h-3 w-12 rounded bg-github-bg-tertiary animate-pulse align-middle"
    />
  );
}

function SummaryCard({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex-1 min-w-[9rem] p-3 rounded-md border border-github-border bg-github-bg-tertiary">
      <div className="text-xs uppercase tracking-wide text-github-text-muted mb-1">{label}</div>
      <div className="text-lg font-semibold text-github-text-primary tabular-nums">{children}</div>
    </div>
  );
}

interface SizeRowProps {
  label: string;
  hint?: string;
  totals: SizeTotals;
  sizeState: SizeState;
  note?: ReactNode;
}

function SizeRow({ label, hint, totals, sizeState, note }: SizeRowProps) {
  const ready = sizeState.status === 'ready';
  const percent = formatPercentChange(totals.old, totals.new);
  return (
    <tr className="border-t border-github-border">
      <th scope="row" className="py-2 pr-4 text-left font-medium text-github-text-primary">
        {label}
        {hint && <span className="ml-1 text-xs font-normal text-github-text-muted">{hint}</span>}
      </th>
      <td className="py-2 px-3 text-right">{ready ? formatBytes(totals.old) : <Pending />}</td>
      <td className="py-2 px-3 text-right">{ready ? formatBytes(totals.new) : <Pending />}</td>
      <td className="py-2 pl-3 text-right font-medium">
        {ready ? (
          <>
            <SizeChange totals={totals} />
            {percent && (
              <span className="ml-1.5 text-xs font-normal text-github-text-muted">{percent}</span>
            )}
          </>
        ) : (
          <Pending />
        )}
      </td>
      <td className="py-2 pl-4 text-left text-xs text-github-text-muted">{note}</td>
    </tr>
  );
}

function SizeDeltaCell({ totals, sizeState }: { totals: SizeTotals; sizeState: SizeState }) {
  if (sizeState.status === 'loading') return <Pending />;
  if (sizeState.status !== 'ready') return <span className="text-github-text-muted">—</span>;
  return <SizeChange totals={totals} />;
}

function sizeOf(
  size: FileSizeStats | undefined,
  key: 'bytes' | 'gzip' | 'minGzip',
): SizeTotals | null {
  if (!size) return null;
  const oldValue = size.old ? size.old[key] : 0;
  const newValue = size.new ? size.new[key] : 0;
  if (oldValue === null || newValue === null) return null;
  const delta = newValue - oldValue;
  return {
    old: oldValue,
    new: newValue,
    gained: Math.max(delta, 0),
    lost: Math.max(-delta, 0),
  };
}

function describeSizeChange(size: FileSizeStats | undefined, raw: SizeTotals): string {
  if (!size?.old) return `new · ${formatBytes(raw.new)}`;
  if (!size.new) return `deleted · ${formatBytes(raw.old)}`;
  return `${formatBytes(raw.old)} → ${formatBytes(raw.new)}`;
}

interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: SelectOption[];
}) {
  const id = `diff-stats-filter-${label.toLowerCase()}`;
  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-xs font-medium text-github-text-secondary">
        {label}
      </label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="p-1.5 pr-6 bg-github-bg-tertiary border border-github-border rounded text-github-text-primary text-sm"
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );
}

export function DiffStatsModal({
  isOpen,
  onClose,
  files,
  settings,
  sizeStatsQuery,
  reloadKey,
  onNavigateToFile,
  onConfigure,
}: DiffStatsModalProps) {
  const { enableScope, disableScope } = useHotkeysContext();
  const [typeFilter, setTypeFilter] = useState<string>(ALL);
  const [folderFilter, setFolderFilter] = useState<string>(ALL);
  const [breakdown, setBreakdown] = useState<Breakdown>('fileType');
  const sizeState = useSizeStats(isOpen, sizeStatsQuery, reloadKey);

  useHotkeys('escape', () => onClose(), { enabled: isOpen }, [onClose, isOpen]);

  useEffect(() => {
    if (!isOpen) return undefined;
    disableScope('navigation');
    return () => enableScope('navigation');
  }, [isOpen, enableScope, disableScope]);

  const sizeMap = useMemo(() => {
    if (sizeState.status !== 'ready') return null;
    return new Map(sizeState.response.files.map((size) => [size.path, size]));
  }, [sizeState]);

  const entries = useMemo(
    () => buildFileStatsEntries(files, settings, sizeMap),
    [files, settings, sizeMap],
  );

  // Cross-filtering: each breakdown ignores its own filter so its rows stay comparable.
  const matchesType = (entry: FileStatsEntry) =>
    typeFilter === ALL || entry.fileType === typeFilter;
  const matchesFolder = (entry: FileStatsEntry) =>
    folderFilter === ALL || entry.folder === folderFilter;

  const filtered = entries.filter((entry) => matchesType(entry) && matchesFolder(entry));
  const totals: StatsTotals = sumEntries(filtered);

  const typeGroups = groupEntries(entries.filter(matchesFolder), 'fileType', settings);
  const folderGroups = groupEntries(entries.filter(matchesType), 'folder', settings);

  const typeOptions = useMemo((): SelectOption[] => {
    const counts = new Map<string, number>();
    entries.forEach((entry) => counts.set(entry.fileType, (counts.get(entry.fileType) ?? 0) + 1));
    const ids = [...settings.fileTypes.map((fileType) => fileType.id), OTHER_FILE_TYPE_ID];
    return [
      { value: ALL, label: `All types (${entries.length})` },
      ...ids.map((id) => ({
        value: id,
        label: `${getFileTypeLabelById(id, settings)} (${counts.get(id) ?? 0})`,
        disabled: !counts.has(id),
      })),
    ];
  }, [entries, settings]);

  const folderOptions = useMemo(
    () => [
      { value: ALL, label: `All folders (${entries.length})` },
      ...groupEntries(entries, 'folder', settings).map((group) => ({
        value: group.key,
        label: `${group.label} (${group.totals.files})`,
      })),
    ],
    [entries, settings],
  );

  // Reset filters that point at groups which vanished (settings edit, diff reload).
  useEffect(() => {
    if (typeFilter !== ALL && !typeOptions.some((o) => o.value === typeFilter && !o.disabled)) {
      setTypeFilter(ALL);
    }
    if (folderFilter !== ALL && !folderOptions.some((o) => o.value === folderFilter)) {
      setFolderFilter(ALL);
    }
  }, [typeOptions, folderOptions, typeFilter, folderFilter]);

  if (!isOpen) return null;

  const ready = sizeState.status === 'ready';
  const minifyAvailable = sizeState.status === 'ready' && sizeState.response.minifyAvailable;
  const sizeNotice =
    sizeState.status === 'unavailable'
      ? 'Sizes need file contents, which a diff read from stdin does not have.'
      : sizeState.status === 'error'
        ? sizeState.message
        : null;
  const isFiltered = typeFilter !== ALL || folderFilter !== ALL;

  const fileRows = [...filtered].sort((a, b) => {
    const delta = (entry: FileStatsEntry) => {
      const raw = sizeOf(entry.size, 'bytes');
      return raw ? Math.abs(raw.new - raw.old) : entry.file.additions + entry.file.deletions;
    };
    return delta(b) - delta(a);
  });

  const groupRows = breakdown === 'fileType' ? typeGroups : folderGroups;
  const activeGroupKey = breakdown === 'fileType' ? typeFilter : folderFilter;
  const toggleGroup = (key: string) => {
    const setter = breakdown === 'fileType' ? setTypeFilter : setFolderFilter;
    setter(activeGroupKey === key ? ALL : key);
  };

  const headerCell =
    'py-2 px-3 text-right font-medium text-xs text-github-text-secondary whitespace-nowrap';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="diff-stats-title"
        className="relative bg-github-bg-secondary border border-github-border rounded-lg shadow-lg w-full max-w-6xl mx-4 max-h-[90vh] flex flex-col"
      >
        <div className="flex items-center justify-between px-4 py-3 border-b border-github-border">
          <h2
            id="diff-stats-title"
            className="text-lg font-semibold text-github-text-primary flex items-center gap-2"
          >
            <BarChart3 size={20} />
            Diff stats
          </h2>
          <button
            onClick={onClose}
            className="text-github-text-secondary hover:text-github-text-primary p-1"
            aria-label="Close diff stats"
          >
            <X size={18} />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3 px-4 py-3 border-b border-github-border">
          <FilterSelect
            label="Type"
            value={typeFilter}
            onChange={setTypeFilter}
            options={typeOptions}
          />
          <FilterSelect
            label="Folder"
            value={folderFilter}
            onChange={setFolderFilter}
            options={folderOptions}
          />
          {isFiltered && (
            <button
              type="button"
              onClick={() => {
                setTypeFilter(ALL);
                setFolderFilter(ALL);
              }}
              className="text-xs text-github-text-secondary hover:text-github-text-primary underline"
            >
              Clear filters
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-5 text-sm">
          <div className="flex flex-wrap gap-3">
            <SummaryCard label="Files">{formatCount(totals.files)}</SummaryCard>
            <SummaryCard label="Lines">
              <NetChange
                added={totals.additions}
                removed={totals.deletions}
                netClassName="font-semibold"
                breakdownClassName="text-sm font-normal"
              />
            </SummaryCard>
            <SummaryCard label="Characters">
              <NetChange
                added={totals.charsAdded}
                removed={totals.charsRemoved}
                netClassName="font-semibold"
                breakdownClassName="text-sm font-normal"
              />
            </SummaryCard>
          </div>

          <div>
            {sizeNotice ? (
              <p className="text-sm text-github-text-secondary">{sizeNotice}</p>
            ) : (
              <table className="w-full tabular-nums" aria-label="Size of the changed files">
                <thead>
                  <tr>
                    <th className="py-2 pr-4 text-left font-medium text-xs text-github-text-secondary">
                      Size
                    </th>
                    <th className={headerCell}>Before</th>
                    <th className={headerCell}>After</th>
                    <th className={headerCell}>Change</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  <SizeRow label="Raw" totals={totals.bytes} sizeState={sizeState} />
                  <SizeRow label="Gzip" totals={totals.gzip} sizeState={sizeState} />
                  <SizeRow
                    label="Min + gzip"
                    totals={totals.minGzip}
                    sizeState={sizeState}
                    note={
                      ready
                        ? minifyAvailable
                          ? `${totals.minifiableFiles} of ${totals.files} files (JS, TS, CSS, JSON)`
                          : 'Minifier unavailable'
                        : null
                    }
                  />
                </tbody>
              </table>
            )}
            <p className="mt-2 text-xs text-github-text-muted">
              Sizes cover the whole content of each changed file, before and after the change (1 kB
              = 1000 bytes, gzip level 9). Characters count the added and removed lines.
            </p>
          </div>

          <div>
            <div className="flex items-center gap-1 mb-2" role="tablist" aria-label="Breakdown">
              {BREAKDOWNS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={breakdown === tab.id}
                  onClick={() => setBreakdown(tab.id)}
                  className={`px-3 py-1.5 text-xs font-medium rounded border transition-colors ${
                    breakdown === tab.id
                      ? 'bg-github-accent text-white border-github-accent'
                      : 'bg-github-bg-tertiary text-github-text-secondary border-github-border hover:text-github-text-primary'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
              {breakdown !== 'file' && (
                <span className="ml-2 text-xs text-github-text-muted">Click a row to filter</span>
              )}
            </div>

            <div className="overflow-x-auto border border-github-border rounded-md">
              <table className="w-full tabular-nums">
                <thead className="bg-github-bg-tertiary">
                  <tr>
                    <th className="py-2 px-3 text-left font-medium text-xs text-github-text-secondary">
                      {breakdown === 'fileType'
                        ? 'Type'
                        : breakdown === 'folder'
                          ? 'Folder'
                          : 'File'}
                    </th>
                    {breakdown !== 'file' && <th className={headerCell}>Files</th>}
                    <th className={headerCell}>Lines</th>
                    <th className={headerCell}>Chars</th>
                    <th className={headerCell}>Raw</th>
                    <th className={headerCell}>Gzip</th>
                    <th className={headerCell}>Min + gz</th>
                  </tr>
                </thead>
                <tbody>
                  {breakdown !== 'file' &&
                    groupRows.map((group) => {
                      const isActive = activeGroupKey === group.key;
                      return (
                        <tr
                          key={group.key || '__ungrouped__'}
                          onClick={() => toggleGroup(group.key)}
                          aria-selected={isActive}
                          className={`border-t border-github-border cursor-pointer hover:bg-github-bg-tertiary ${
                            isActive ? 'bg-github-bg-tertiary' : ''
                          }`}
                        >
                          <td
                            className={`py-2 px-3 font-medium ${
                              isActive ? 'text-github-accent' : 'text-github-text-primary'
                            } ${breakdown === 'folder' ? 'font-mono text-xs' : ''}`}
                          >
                            {group.label}
                          </td>
                          <td className="py-2 px-3 text-right">{group.totals.files}</td>
                          <td className="py-2 px-3 text-right">
                            <NetChange
                              added={group.totals.additions}
                              removed={group.totals.deletions}
                            />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <NetChange
                              added={group.totals.charsAdded}
                              removed={group.totals.charsRemoved}
                            />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <SizeDeltaCell totals={group.totals.bytes} sizeState={sizeState} />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <SizeDeltaCell totals={group.totals.gzip} sizeState={sizeState} />
                          </td>
                          <td className="py-2 px-3 text-right">
                            {ready && group.totals.minifiableFiles === 0 ? (
                              <span className="text-github-text-muted">—</span>
                            ) : (
                              <SizeDeltaCell totals={group.totals.minGzip} sizeState={sizeState} />
                            )}
                          </td>
                        </tr>
                      );
                    })}

                  {breakdown === 'file' &&
                    fileRows.map((entry) => {
                      const raw = sizeOf(entry.size, 'bytes');
                      const gz = sizeOf(entry.size, 'gzip');
                      const minGz = sizeOf(entry.size, 'minGzip');
                      return (
                        <tr
                          key={entry.file.path}
                          onClick={() => {
                            onNavigateToFile(entry.file.path);
                            onClose();
                          }}
                          className="border-t border-github-border cursor-pointer hover:bg-github-bg-tertiary"
                          title={`Go to ${entry.file.path}`}
                        >
                          <td className="py-2 px-3 max-w-[22rem]">
                            <div className="font-mono text-xs text-github-text-primary truncate">
                              {entry.file.path}
                            </div>
                            <div className="text-[11px] text-github-text-muted">
                              {getFileTypeLabelById(entry.fileType, settings)} ·{' '}
                              {getFolderLabel(entry.folder)}
                              {raw && ready && <> · {describeSizeChange(entry.size, raw)}</>}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right">
                            <NetChange
                              added={entry.file.additions}
                              removed={entry.file.deletions}
                            />
                          </td>
                          <td className="py-2 px-3 text-right">
                            <NetChange added={entry.charsAdded} removed={entry.charsRemoved} />
                          </td>
                          {[raw, gz, minGz].map((value, index) => (
                            <td key={index} className="py-2 px-3 text-right">
                              {sizeState.status === 'loading' ? (
                                <Pending />
                              ) : value ? (
                                <SizeChange totals={value} showBreakdown={false} />
                              ) : (
                                <span className="text-github-text-muted">—</span>
                              )}
                            </td>
                          ))}
                        </tr>
                      );
                    })}

                  {(breakdown === 'file' ? fileRows.length : groupRows.length) === 0 && (
                    <tr>
                      <td colSpan={7} className="py-6 text-center text-github-text-muted">
                        No files match these filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        <div className="flex items-center justify-between px-4 py-3 border-t border-github-border">
          <button
            type="button"
            onClick={onConfigure}
            className="inline-flex items-center gap-1.5 text-sm text-github-text-secondary hover:text-github-text-primary"
          >
            <Settings size={14} />
            Configure types &amp; folders
          </button>
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm bg-github-accent text-white rounded hover:bg-green-600"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
