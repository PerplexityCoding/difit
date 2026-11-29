import { execFileSync } from 'child_process';
import { gzipSync } from 'zlib';

import { describe, expect, it } from 'vitest';

import type { DiffFile } from '../types/diff';

import {
  computeContentSize,
  computeDiffSizeStats,
  parseCatFileBatchOutput,
  readBlobsWithCatFile,
  type BlobReader,
} from './size-stats';

describe('computeContentSize', () => {
  it('computes raw, gzip and minified+gzip sizes for TypeScript', async () => {
    const source = Buffer.from(
      'export function add(first: number, second: number): number {\n  // comment\n  return first + second;\n}\n',
    );
    const size = await computeContentSize(source, 'src/add.ts');
    expect(size.bytes).toBe(source.length);
    expect(size.gzip).toBe(gzipSync(source, { level: 9 }).length);
    expect(size.minGzip).not.toBeNull();
    expect(size.minGzip).toBeLessThan(size.gzip);
  });

  it('minifies JSON without esbuild', async () => {
    const size = await computeContentSize(
      Buffer.from('{\n  "a": 1,\n  "b": [1, 2]\n}\n'),
      'x.json',
    );
    expect(size.minGzip).toBe(gzipSync('{"a":1,"b":[1,2]}', { level: 9 }).length);
  });

  it('leaves min+gzip empty for non-minifiable, binary or unparsable content', async () => {
    expect((await computeContentSize(Buffer.from('# Title\n'), 'README.md')).minGzip).toBeNull();
    expect((await computeContentSize(Buffer.from([0, 1, 2, 3]), 'weird.js')).minGzip).toBeNull();
    expect((await computeContentSize(Buffer.from('const = ;'), 'broken.ts')).minGzip).toBeNull();
  });
});

describe('parseCatFileBatchOutput', () => {
  it('splits found and missing objects in request order', () => {
    const output = Buffer.concat([
      Buffer.from('aaaa blob 5\nhello\n'),
      Buffer.from('HEAD:missing.txt missing\n'),
      Buffer.from('bbbb tree 3\nxyz\n'),
      Buffer.from('cccc blob 0\n\n'),
    ]);
    const result = parseCatFileBatchOutput(output, 5);
    expect(result.map((entry) => entry?.toString() ?? null)).toEqual([
      'hello',
      null,
      null,
      '',
      null,
    ]);
  });

  it('keeps content that contains newlines intact', () => {
    const output = Buffer.from('abcd blob 6\na\nb\nc\n\n');
    expect(parseCatFileBatchOutput(output, 1)[0]?.toString()).toBe('a\nb\nc\n');
  });
});

describe('readBlobsWithCatFile', () => {
  it('reads blobs from the current repository', async () => {
    const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim();
    const expected = execFileSync('git', ['show', 'HEAD:package.json'], { cwd: repoRoot });
    const [packageJson, missing] = await readBlobsWithCatFile(repoRoot, [
      'HEAD:package.json',
      'HEAD:does/not/exist.txt',
    ]);
    expect(packageJson?.equals(expected)).toBe(true);
    expect(missing).toBeNull();
  });
});

describe('computeDiffSizeStats', () => {
  const file = (path: string, status: DiffFile['status'], oldPath?: string): DiffFile => ({
    path,
    status,
    additions: 0,
    deletions: 0,
    chunks: [],
    ...(oldPath ? { oldPath } : {}),
  });

  it('reads old and new sides per status, following renames', async () => {
    const requests: { ref: string; paths: string[] }[] = [];
    const reader: BlobReader = {
      readBlobs: (paths, ref) => {
        requests.push({ ref, paths });
        return Promise.resolve(new Map(paths.map((path) => [path, Buffer.from(`${ref}:${path}`)])));
      },
    };

    const stats = await computeDiffSizeStats(
      [
        file('added.md', 'added'),
        file('deleted.md', 'deleted'),
        file('new-name.md', 'renamed', 'old-name.md'),
      ],
      { oldRef: 'base', newRef: 'target' },
      reader,
    );

    expect(requests).toEqual([
      { ref: 'base', paths: ['deleted.md', 'old-name.md'] },
      { ref: 'target', paths: ['added.md', 'new-name.md'] },
    ]);
    expect(
      stats.map((entry) => [entry.path, entry.old?.bytes ?? null, entry.new?.bytes ?? null]),
    ).toEqual([
      ['added.md', null, 'target:added.md'.length],
      ['deleted.md', 'base:deleted.md'.length, null],
      ['new-name.md', 'base:old-name.md'.length, 'target:new-name.md'.length],
    ]);
  });
});
