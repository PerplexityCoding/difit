/**
 * difit fork (claude replies): unified diff text from a parsed `DiffResponse`,
 * for the `<diff>` excerpt of events and for `get_diff`. Pure.
 */
import type { DiffChunk, DiffFile, DiffLine, DiffResponse, DiffSide } from '../../types/diff.js';

import { truncateBytes } from './sanitize.js';

const EXCERPT_MAX_LINES = 20;
const HUNKS_MAX_BYTES = 64 * 1024;

function prefix(line: DiffLine): string {
  if (line.type === 'add') return '+';
  if (line.type === 'delete' || line.type === 'remove') return '-';
  return ' ';
}

function formatLine(line: DiffLine): string {
  return `${prefix(line)}${line.content}`;
}

export function findDiffFile(diff: DiffResponse, filePath: string): DiffFile | undefined {
  return (
    diff.files.find((file) => file.path === filePath) ??
    diff.files.find((file) => file.oldPath === filePath)
  );
}

function lineNumberOn(line: DiffLine, side: DiffSide): number | undefined {
  return side === 'old' ? line.oldLineNumber : line.newLineNumber;
}

export function lineRange(line: number | { start: number; end: number }): {
  start: number;
  end: number;
} {
  return typeof line === 'number' ? { start: line, end: line } : line;
}

/**
 * Up to `maxLines` lines of the hunk around the selection, with the hunk
 * header. Null when the file or the lines aren't in the diff (e.g. a comment
 * on an expanded context line).
 */
export function buildDiffExcerpt(
  diff: DiffResponse | null,
  thread: {
    filePath: string;
    position: { side: DiffSide; line: number | { start: number; end: number } };
  },
  maxLines = EXCERPT_MAX_LINES,
): string | null {
  if (!diff) return null;
  const file = findDiffFile(diff, thread.filePath);
  if (!file) return null;
  const { start, end } = lineRange(thread.position.line);
  const side = thread.position.side;

  for (const chunk of file.chunks) {
    const indexes = chunk.lines.flatMap((line, index) => {
      const n = lineNumberOn(line, side);
      return n !== undefined && n >= start && n <= end ? [index] : [];
    });
    const first = indexes[0];
    const last = indexes.at(-1);
    if (first === undefined || last === undefined) continue;

    const span = last - first + 1;
    let from: number;
    if (span >= maxLines) {
      from = first;
    } else {
      const pad = Math.floor((maxLines - span) / 2);
      from = Math.max(0, Math.min(first - pad, chunk.lines.length - maxLines));
    }
    const to = Math.min(chunk.lines.length, from + maxLines);
    return [chunk.header, ...chunk.lines.slice(from, to).map(formatLine)].join('\n');
  }
  return null;
}

function formatChunk(chunk: DiffChunk): string {
  return [chunk.header, ...chunk.lines.map(formatLine)].join('\n');
}

/** The file's hunks as unified diff text, capped at `maxBytes`. */
export function formatFileHunks(
  file: DiffFile,
  maxBytes = HUNKS_MAX_BYTES,
): { text: string; truncated: boolean } {
  const header = [
    `--- ${file.status === 'added' ? '/dev/null' : `a/${file.oldPath ?? file.path}`}`,
    `+++ ${file.status === 'deleted' ? '/dev/null' : `b/${file.path}`}`,
  ];
  const text = [...header, ...file.chunks.map(formatChunk)].join('\n');
  return truncateBytes(text, maxBytes);
}
