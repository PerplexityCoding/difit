// difit fork (diff stats): the "Stats" tab of the settings modal.

import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';

import { createId } from '../../utils/createId';
import {
  formatPatternInput,
  parsePatternInput,
  type StatsFileType,
  type StatsSettings,
} from '../utils/diffStats';

interface PatternTextareaProps {
  id: string;
  value: string[];
  onChange: (patterns: string[]) => void;
  rows: number;
  placeholder: string;
  ariaLabel?: string;
}

// Keeps the raw text locally so blank lines / trailing commas survive typing,
// while resyncing when the parsed value changes from outside (e.g. reset).
function PatternTextarea({
  id,
  value,
  onChange,
  rows,
  placeholder,
  ariaLabel,
}: PatternTextareaProps) {
  const valueKey = value.join('\n');
  const [text, setText] = useState(() => formatPatternInput(value));
  const [syncedKey, setSyncedKey] = useState(valueKey);

  if (valueKey !== syncedKey) {
    setSyncedKey(valueKey);
    if (parsePatternInput(text).join('\n') !== valueKey) {
      setText(formatPatternInput(value));
    }
  }

  return (
    <textarea
      id={id}
      aria-label={ariaLabel}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const parsed = parsePatternInput(e.target.value);
        setSyncedKey(parsed.join('\n'));
        onChange(parsed);
      }}
      rows={rows}
      spellCheck={false}
      placeholder={placeholder}
      className="w-full p-2 bg-github-bg-secondary border border-github-border rounded text-github-text-primary text-sm font-mono"
    />
  );
}

interface StatsSettingsSectionProps {
  stats: StatsSettings;
  onChange: (stats: StatsSettings) => void;
}

const iconButtonClass =
  'p-1.5 rounded text-github-text-secondary hover:text-github-text-primary hover:bg-github-bg-primary disabled:opacity-30 disabled:pointer-events-none';

export function StatsSettingsSection({ stats, onChange }: StatsSettingsSectionProps) {
  const updateFileType = (index: number, patch: Partial<StatsFileType>) => {
    const fileTypes = stats.fileTypes.map((fileType, i) =>
      i === index ? { ...fileType, ...patch } : fileType,
    );
    onChange({ ...stats, fileTypes });
  };

  const moveFileType = (index: number, offset: -1 | 1) => {
    const target = index + offset;
    if (target < 0 || target >= stats.fileTypes.length) return;
    const fileTypes = [...stats.fileTypes];
    const [moved] = fileTypes.splice(index, 1);
    if (!moved) return;
    fileTypes.splice(target, 0, moved);
    onChange({ ...stats, fileTypes });
  };

  const removeFileType = (index: number) => {
    onChange({ ...stats, fileTypes: stats.fileTypes.filter((_, i) => i !== index) });
  };

  const addFileType = () => {
    onChange({
      ...stats,
      fileTypes: [...stats.fileTypes, { id: createId(), label: 'New type', patterns: [] }],
    });
  };

  return (
    <div className="space-y-8">
      <section>
        <h3 className="text-sm font-medium text-github-text-primary mb-1">File types</h3>
        <p className="text-sm text-github-text-secondary mb-3">
          A file counts in the <strong>first</strong> type with a matching glob, so keep narrow
          types (Spec) above broad ones (Code). Files matching none are counted as <em>Other</em>.
          One pattern per line; patterns without a <code>/</code> match the file name anywhere.
        </p>
        <ol className="space-y-3" aria-label="File types">
          {stats.fileTypes.map((fileType, index) => (
            <li
              key={fileType.id}
              className="p-3 bg-github-bg-tertiary border border-github-border rounded space-y-2"
            >
              <div className="flex items-center gap-2">
                <span className="text-xs font-mono text-github-text-muted w-5 text-right">
                  {index + 1}.
                </span>
                <input
                  type="text"
                  value={fileType.label}
                  aria-label={`File type ${index + 1} name`}
                  onChange={(e) => updateFileType(index, { label: e.target.value })}
                  placeholder="Name"
                  className="flex-1 min-w-0 p-1.5 bg-github-bg-secondary border border-github-border rounded text-github-text-primary text-sm font-medium"
                />
                <button
                  type="button"
                  className={iconButtonClass}
                  onClick={() => moveFileType(index, -1)}
                  disabled={index === 0}
                  title="Move up (matched earlier)"
                  aria-label={`Move ${fileType.label || 'file type'} up`}
                >
                  <ArrowUp size={14} />
                </button>
                <button
                  type="button"
                  className={iconButtonClass}
                  onClick={() => moveFileType(index, 1)}
                  disabled={index === stats.fileTypes.length - 1}
                  title="Move down (matched later)"
                  aria-label={`Move ${fileType.label || 'file type'} down`}
                >
                  <ArrowDown size={14} />
                </button>
                <button
                  type="button"
                  className={`${iconButtonClass} hover:text-github-danger`}
                  onClick={() => removeFileType(index)}
                  title="Remove this type"
                  aria-label={`Remove ${fileType.label || 'file type'}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
              <PatternTextarea
                id={`stats-type-${fileType.id}`}
                ariaLabel={`${fileType.label || 'File type'} patterns`}
                value={fileType.patterns}
                onChange={(patterns) => updateFileType(index, { patterns })}
                rows={Math.min(Math.max(fileType.patterns.length, 2), 6)}
                placeholder={'*.ts\nsrc/**'}
              />
            </li>
          ))}
        </ol>
        <button
          type="button"
          onClick={addFileType}
          className="mt-3 inline-flex items-center gap-1.5 px-3 py-1.5 text-sm rounded border border-dashed border-github-border text-github-text-secondary hover:text-github-text-primary hover:border-github-accent"
        >
          <Plus size={14} />
          Add file type
        </button>
      </section>

      <section>
        <label
          htmlFor="stats-folders"
          className="block text-sm font-medium text-github-text-primary mb-1"
        >
          Folders
        </label>
        <p className="text-sm text-github-text-secondary mb-3">
          Folder globs matched from the repository root, one per line. A <code>*</code> segment
          gives each matching folder its own group: <code>packages/*</code> →{' '}
          <code>packages/site/</code>, <code>packages/client/</code>, … Files in no folder are
          grouped as <em>Elsewhere</em>.
        </p>
        <PatternTextarea
          id="stats-folders"
          value={stats.folders}
          onChange={(folders) => onChange({ ...stats, folders })}
          rows={5}
          placeholder={'packages/*\napps/*\ntools'}
        />
      </section>
    </div>
  );
}
