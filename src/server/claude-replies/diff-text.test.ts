import { describe, expect, it } from 'vitest';

import type { DiffFile, DiffLine, DiffResponse } from '../../types/diff.js';

import { buildDiffExcerpt, formatFileHunks } from './diff-text.js';

function file(lineCount: number): DiffFile {
  const lines: DiffLine[] = Array.from({ length: lineCount }, (_, i) => ({
    type: 'normal',
    content: `ctx ${i + 1}`,
    oldLineNumber: i + 1,
    newLineNumber: i + 1,
  }));
  // Replace line 10 with a delete + add.
  lines.splice(
    9,
    1,
    { type: 'delete', content: 'old 10', oldLineNumber: 10 },
    { type: 'add', content: 'new 10', newLineNumber: 10 },
  );
  return {
    path: 'src/a.ts',
    status: 'modified',
    additions: 1,
    deletions: 1,
    chunks: [
      {
        header: `@@ -1,${lineCount} +1,${lineCount} @@`,
        oldStart: 1,
        oldLines: lineCount,
        newStart: 1,
        newLines: lineCount,
        lines,
      },
    ],
  };
}

const diff = (f: DiffFile): DiffResponse => ({ commit: 'x', files: [f] });

describe('buildDiffExcerpt', () => {
  it('centres up to 20 lines around the selection, with the hunk header', () => {
    const excerpt = buildDiffExcerpt(diff(file(60)), {
      filePath: 'src/a.ts',
      position: { side: 'new', line: 10 },
    });
    const lines = excerpt?.split('\n') ?? [];
    expect(lines[0]).toBe('@@ -1,60 +1,60 @@');
    expect(lines).toHaveLength(21);
    expect(lines).toContain('+new 10');
    expect(lines).toContain('-old 10');
  });

  it('uses old line numbers for the old side', () => {
    const excerpt = buildDiffExcerpt(diff(file(5 + 10)), {
      filePath: 'src/a.ts',
      position: { side: 'old', line: { start: 10, end: 10 } },
    });
    expect(excerpt).toContain('-old 10');
  });

  it('returns null when the file or line is not in the diff', () => {
    expect(
      buildDiffExcerpt(diff(file(20)), { filePath: 'nope.ts', position: { side: 'new', line: 1 } }),
    ).toBeNull();
    expect(
      buildDiffExcerpt(diff(file(20)), {
        filePath: 'src/a.ts',
        position: { side: 'new', line: 500 },
      }),
    ).toBeNull();
    expect(
      buildDiffExcerpt(null, { filePath: 'src/a.ts', position: { side: 'new', line: 1 } }),
    ).toBeNull();
  });
});

describe('formatFileHunks', () => {
  it('prints a unified diff of the file and caps it', () => {
    const { text, truncated } = formatFileHunks(file(12));
    expect(text.split('\n').slice(0, 3)).toEqual([
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1,12 +1,12 @@',
    ]);
    expect(truncated).toBe(false);
    expect(formatFileHunks(file(2000), 1000)).toMatchObject({ truncated: true });
  });
});
