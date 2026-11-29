// difit fork (diff stats): raw / gzip / minified+gzip sizes of diff files.

import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { promisify } from 'util';
import { gzip as gzipCallback, constants as zlibConstants } from 'zlib';

import type { ContentSize, FileSizeStats } from '../types/diffStats.js';
import type { DiffFile } from '../types/diff.js';
import { getFileExtension } from '../utils/fileUtils.js';

const gzip = promisify(gzipCallback);

type EsbuildLoader = 'js' | 'jsx' | 'ts' | 'tsx' | 'css';
type MinifyLoader = EsbuildLoader | 'json';

const MINIFY_LOADERS: Record<string, MinifyLoader> = {
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  css: 'css',
  json: 'json',
};

const BINARY_SCAN_BYTES = 8000;
const SIZE_CACHE_LIMIT = 5000;
const COMPUTE_CONCURRENCY = 8;

type TransformFn = (
  input: string,
  options: { loader: EsbuildLoader; minify: boolean; logLevel: 'silent' },
) => Promise<{ code: string }>;

let transformPromise: Promise<TransformFn | null> | null = null;

// esbuild ships a native binary; load it lazily and degrade gracefully when it is missing.
function loadTransform(): Promise<TransformFn | null> {
  transformPromise ??= import('esbuild')
    .then((module) => module.transform as TransformFn)
    .catch(() => null);
  return transformPromise;
}

export async function isMinifyAvailable(): Promise<boolean> {
  return (await loadTransform()) !== null;
}

function getMinifyLoader(filePath: string): MinifyLoader | null {
  const extension = getFileExtension(filePath);
  return extension ? (MINIFY_LOADERS[extension] ?? null) : null;
}

function isBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, BINARY_SCAN_BYTES).includes(0);
}

async function gzipSize(input: Buffer | string): Promise<number> {
  const compressed = await gzip(input, { level: zlibConstants.Z_BEST_COMPRESSION });
  return compressed.length;
}

async function minify(source: string, loader: MinifyLoader): Promise<string | null> {
  if (loader === 'json') {
    try {
      return JSON.stringify(JSON.parse(source));
    } catch {
      return null;
    }
  }

  const transform = await loadTransform();
  if (!transform) {
    return null;
  }
  try {
    const result = await transform(source, { loader, minify: true, logLevel: 'silent' });
    return result.code;
  } catch {
    // Syntax the minifier cannot parse (or a non-standard dialect): no min size.
    return null;
  }
}

const sizeCache = new Map<string, ContentSize>();

export async function computeContentSize(buffer: Buffer, filePath: string): Promise<ContentSize> {
  const loader = isBinary(buffer) ? null : getMinifyLoader(filePath);
  const cacheKey = `${loader ?? '-'}:${createHash('sha1').update(buffer).digest('hex')}`;
  const cached = sizeCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const gzipBytes = await gzipSize(buffer);
  let minGzip: number | null = null;
  if (loader) {
    const minified = await minify(buffer.toString('utf8'), loader);
    if (minified !== null) {
      minGzip = await gzipSize(minified);
    }
  }

  const size: ContentSize = { bytes: buffer.length, gzip: gzipBytes, minGzip };
  if (sizeCache.size >= SIZE_CACHE_LIMIT) {
    const oldestKey = sizeCache.keys().next().value;
    if (oldestKey !== undefined) {
      sizeCache.delete(oldestKey);
    }
  }
  sizeCache.set(cacheKey, size);
  return size;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index] as T);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface BlobReader {
  /** Returns the contents of each path at `ref`; missing paths are left out of the map. */
  readBlobs(paths: string[], ref: string): Promise<Map<string, Buffer>>;
}

export async function computeDiffSizeStats(
  files: DiffFile[],
  refs: { oldRef: string; newRef: string },
  reader: BlobReader,
): Promise<FileSizeStats[]> {
  const oldPaths = files
    .filter((file) => file.status !== 'added')
    .map((file) => file.oldPath ?? file.path);
  const newPaths = files.filter((file) => file.status !== 'deleted').map((file) => file.path);

  const [oldBlobs, newBlobs] = await Promise.all([
    oldPaths.length > 0 ? reader.readBlobs(oldPaths, refs.oldRef) : new Map<string, Buffer>(),
    newPaths.length > 0 ? reader.readBlobs(newPaths, refs.newRef) : new Map<string, Buffer>(),
  ]);

  return mapWithConcurrency(files, COMPUTE_CONCURRENCY, async (file) => {
    const oldBlob = file.status === 'added' ? undefined : oldBlobs.get(file.oldPath ?? file.path);
    const newBlob = file.status === 'deleted' ? undefined : newBlobs.get(file.path);
    return {
      path: file.path,
      old: oldBlob ? await computeContentSize(oldBlob, file.oldPath ?? file.path) : null,
      new: newBlob ? await computeContentSize(newBlob, file.path) : null,
    };
  });
}

/**
 * Splits the stdout of `git cat-file --batch` into one entry per requested
 * object, in request order. Missing objects yield `null`.
 */
export function parseCatFileBatchOutput(output: Buffer, count: number): (Buffer | null)[] {
  const results: (Buffer | null)[] = [];
  let offset = 0;

  while (results.length < count && offset < output.length) {
    const headerEnd = output.indexOf(0x0a, offset);
    if (headerEnd === -1) {
      break;
    }
    const header = output.subarray(offset, headerEnd).toString('utf8');
    offset = headerEnd + 1;

    // `<oid> <type> <size>` for found objects; `<input> missing` / `<input> ambiguous` otherwise.
    const match = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header);
    if (!match) {
      results.push(null);
      continue;
    }

    const size = Number(match[2]);
    const content = output.subarray(offset, offset + size);
    offset += size + 1; // trailing LF after the content
    results.push(match[1] === 'blob' ? Buffer.from(content) : null);
  }

  while (results.length < count) {
    results.push(null);
  }
  return results;
}

/** Reads many blobs with a single `git cat-file --batch` process. */
export function readBlobsWithCatFile(
  repoPath: string,
  objectNames: string[],
): Promise<(Buffer | null)[]> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn('git', ['cat-file', '--batch'], { cwd: repoPath });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.stderr.resume();
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`git cat-file --batch exited with code ${code}`));
        return;
      }
      resolvePromise(parseCatFileBatchOutput(Buffer.concat(chunks), objectNames.length));
    });
    child.stdin.on('error', reject);
    child.stdin.end(objectNames.map((name) => `${name}\n`).join(''));
  });
}
