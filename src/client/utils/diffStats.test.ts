import { describe, expect, it } from 'vitest';

import type { DiffFile } from '../../types/diff';
import type { FileSizeStats } from '../../types/diffStats';

import {
  buildFileStatsEntries,
  classifyFileType,
  countCharChanges,
  DEFAULT_STATS_SETTINGS,
  formatBytes,
  formatPercentChange,
  groupEntries,
  normalizeStatsSettings,
  OTHER_FILE_TYPE_ID,
  parsePatternInput,
  resolveFolderGroup,
  sumEntries,
  UNGROUPED_FOLDER_KEY,
} from './diffStats';

function makeFile(path: string, added: string[], removed: string[] = []): DiffFile {
  return {
    path,
    status: 'modified',
    additions: added.length,
    deletions: removed.length,
    chunks: [
      {
        header: '@@ -1 +1 @@',
        oldStart: 1,
        oldLines: removed.length,
        newStart: 1,
        newLines: added.length,
        lines: [
          { type: 'normal', content: 'unchanged context' },
          ...removed.map((content) => ({ type: 'delete' as const, content })),
          ...added.map((content) => ({ type: 'add' as const, content })),
        ],
      },
    ],
  };
}

describe('classifyFileType', () => {
  const types = DEFAULT_STATS_SETTINGS.fileTypes;

  it('puts specs before code because the first matching type wins', () => {
    expect(classifyFileType('packages/site/src/app.spec.ts', types)).toBe('spec');
    expect(classifyFileType('src/App.test.tsx', types)).toBe('spec');
    expect(classifyFileType('src/__tests__/helpers.ts', types)).toBe('spec');
    expect(classifyFileType('packages/site/src/app.ts', types)).toBe('code');
  });

  it('classifies docs and falls back to Other', () => {
    expect(classifyFileType('README.md', types)).toBe('doc');
    expect(classifyFileType('docs/images/screenshot.png', types)).toBe('doc');
    expect(classifyFileType('package.json', types)).toBe(OTHER_FILE_TYPE_ID);
  });

  it('follows the configured order', () => {
    const codeFirst = [...types].sort((a) => (a.id === 'code' ? -1 : 1));
    expect(classifyFileType('src/app.spec.ts', codeFirst)).toBe('code');
  });
});

describe('resolveFolderGroup', () => {
  const folders = ['packages/*', 'tools'];

  it('expands a * segment into one group per folder', () => {
    expect(resolveFolderGroup('packages/site/src/index.ts', folders)).toBe('packages/site');
    expect(resolveFolderGroup('packages/api-client/index.ts', folders)).toBe('packages/api-client');
  });

  it('matches literal folders from the repository root only', () => {
    expect(resolveFolderGroup('tools/build/run.ts', folders)).toBe('tools');
    expect(resolveFolderGroup('src/tools/run.ts', folders)).toBe(UNGROUPED_FOLDER_KEY);
  });

  it('does not treat a file name as a folder', () => {
    expect(resolveFolderGroup('tools', folders)).toBe(UNGROUPED_FOLDER_KEY);
    expect(resolveFolderGroup('packages/README.md', folders)).toBe(UNGROUPED_FOLDER_KEY);
  });

  it('tolerates a trailing slash in patterns', () => {
    expect(resolveFolderGroup('tools/x.ts', ['tools/'])).toBe('tools');
  });
});

describe('countCharChanges', () => {
  it('counts the characters of added and removed lines only', () => {
    expect(countCharChanges(makeFile('a.ts', ['abc', 'de'], ['wxyz']))).toEqual({
      added: 5,
      removed: 4,
    });
  });
});

describe('sumEntries / groupEntries', () => {
  const files = [
    makeFile('packages/site/a.ts', ['12345']),
    makeFile('packages/site/a.spec.ts', ['12'], ['1']),
    makeFile('README.md', ['hello']),
  ];
  const sizes = new Map<string, FileSizeStats>([
    [
      'packages/site/a.ts',
      {
        path: 'packages/site/a.ts',
        old: { bytes: 100, gzip: 60, minGzip: 40 },
        new: { bytes: 150, gzip: 80, minGzip: 50 },
      },
    ],
    [
      'README.md',
      {
        path: 'README.md',
        old: { bytes: 10, gzip: 20, minGzip: null },
        new: { bytes: 30, gzip: 25, minGzip: null },
      },
    ],
  ]);

  it('sums lines, characters and sizes, keeping min+gzip to minifiable files', () => {
    const totals = sumEntries(buildFileStatsEntries(files, DEFAULT_STATS_SETTINGS, sizes));
    expect(totals).toMatchObject({
      files: 3,
      additions: 3,
      deletions: 1,
      charsAdded: 12,
      charsRemoved: 1,
      bytes: { old: 110, new: 180, gained: 70, lost: 0 },
      gzip: { old: 80, new: 105, gained: 25, lost: 0 },
      minGzip: { old: 40, new: 50, gained: 10, lost: 0 },
      minifiableFiles: 1,
    });
  });

  it('counts an added minifiable file in min+gzip', () => {
    const added: FileSizeStats = {
      path: 'x.ts',
      old: null,
      new: { bytes: 10, gzip: 9, minGzip: 8 },
    };
    const totals = sumEntries(
      buildFileStatsEntries(
        [makeFile('x.ts', ['a'])],
        DEFAULT_STATS_SETTINGS,
        new Map([['x.ts', added]]),
      ),
    );
    expect(totals.minGzip).toEqual({ old: 0, new: 8, gained: 8, lost: 0 });
    expect(totals.minifiableFiles).toBe(1);
  });

  it('splits size changes into what growing files gained and shrinking files lost', () => {
    const grow: FileSizeStats = {
      path: 'a.md',
      old: { bytes: 100, gzip: 50, minGzip: null },
      new: { bytes: 300, gzip: 90, minGzip: null },
    };
    const shrink: FileSizeStats = {
      path: 'b.md',
      old: { bytes: 500, gzip: 200, minGzip: null },
      new: { bytes: 450, gzip: 210, minGzip: null },
    };
    const totals = sumEntries(
      buildFileStatsEntries(
        [makeFile('a.md', ['x']), makeFile('b.md', [], ['y'])],
        DEFAULT_STATS_SETTINGS,
        new Map([
          ['a.md', grow],
          ['b.md', shrink],
        ]),
      ),
    );
    expect(totals.bytes).toEqual({ old: 600, new: 750, gained: 200, lost: 50 });
    expect(totals.gzip).toEqual({ old: 250, new: 300, gained: 50, lost: 0 });
  });

  it('groups by type in settings order and by folder with ungrouped files last', () => {
    const entries = buildFileStatsEntries(files, DEFAULT_STATS_SETTINGS, sizes);
    expect(groupEntries(entries, 'fileType', DEFAULT_STATS_SETTINGS).map((g) => g.label)).toEqual([
      'Spec',
      'Code',
      'Doc',
    ]);
    expect(groupEntries(entries, 'folder', DEFAULT_STATS_SETTINGS).map((g) => g.label)).toEqual([
      'packages/site/',
      'Elsewhere',
    ]);
  });
});

describe('normalizeStatsSettings', () => {
  it('falls back to defaults for missing or invalid values', () => {
    expect(normalizeStatsSettings(undefined)).toEqual(DEFAULT_STATS_SETTINGS);
    expect(normalizeStatsSettings('nope')).toEqual(DEFAULT_STATS_SETTINGS);
    expect(normalizeStatsSettings({ folders: ['apps/*'] })).toEqual({
      fileTypes: DEFAULT_STATS_SETTINGS.fileTypes,
      folders: ['apps/*'],
    });
  });

  it('drops malformed and duplicate types and the reserved Other id', () => {
    const normalized = normalizeStatsSettings({
      fileTypes: [
        { id: 'a', label: 'A', patterns: ['*.a', ' ', 3, '*.a'] },
        { id: 'a', label: 'dup', patterns: [] },
        { id: OTHER_FILE_TYPE_ID, label: 'x', patterns: [] },
        null,
        { label: 'no id' },
      ],
      folders: [],
    });
    expect(normalized).toEqual({
      fileTypes: [{ id: 'a', label: 'A', patterns: ['*.a'] }],
      folders: [],
    });
  });
});

describe('formatting', () => {
  it('formats sizes with SI units', () => {
    expect(formatBytes(999)).toBe('999 B');
    expect(formatBytes(1234)).toBe('1.23 kB');
    expect(formatBytes(123_456)).toBe('123.5 kB');
    expect(formatBytes(2_500_000)).toBe('2.50 MB');
  });

  it('formats percent changes, skipping a zero base', () => {
    expect(formatPercentChange(100, 150)).toBe('+50.0%');
    expect(formatPercentChange(200, 100)).toBe('−50.0%');
    expect(formatPercentChange(0, 100)).toBeNull();
  });

  it('parses newline or comma separated patterns', () => {
    expect(parsePatternInput('*.ts, *.tsx\n\n  docs/** ')).toEqual(['*.ts', '*.tsx', 'docs/**']);
  });
});
