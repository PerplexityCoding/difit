/**
 * difit fork (claude replies): the footer the server appends to a `Claude`
 * reply after a reply snapshot, and its parser for the web UI. The footer is
 * the last line of the message body, after a blank line:
 *
 *   difit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6
 *   difit snapshot #1 · a1b2c3d · from HEAD · e07c1f2
 *   difit: no file changes since #4
 *   difit: no file changes
 */

export type ReplyFooter =
  | {
      kind: 'snapshot';
      seq: number;
      sha: string;
      /** `seq` null: the base is the group's HEAD commit. */
      from: { seq: number | null; sha: string };
    }
  | { kind: 'unchanged'; sinceSeq: number | null };

const SEP = ' · ';
const SNAPSHOT_PATTERN =
  /^difit snapshot #(\d+) · ([0-9a-f]{7,64}) · from (?:#(\d+)|HEAD) · ([0-9a-f]{7,64})$/;
const UNCHANGED_PATTERN = /^difit: no file changes(?: since #(\d+))?$/;

export function formatReplyFooter(footer: ReplyFooter): string {
  if (footer.kind === 'unchanged') {
    return footer.sinceSeq === null
      ? 'difit: no file changes'
      : `difit: no file changes since #${footer.sinceSeq}`;
  }
  const from = footer.from.seq === null ? 'HEAD' : `#${footer.from.seq}`;
  return ['difit snapshot #' + footer.seq, footer.sha, `from ${from}`, footer.from.sha].join(SEP);
}

export function parseReplyFooter(line: string): ReplyFooter | null {
  const trimmed = line.trim();
  const snapshot = SNAPSHOT_PATTERN.exec(trimmed);
  if (snapshot) {
    const [, seq = '', sha = '', fromSeq, fromSha = ''] = snapshot;
    return {
      kind: 'snapshot',
      seq: Number(seq),
      sha,
      from: { seq: fromSeq === undefined ? null : Number(fromSeq), sha: fromSha },
    };
  }
  const unchanged = UNCHANGED_PATTERN.exec(trimmed);
  if (unchanged) {
    return {
      kind: 'unchanged',
      sinceSeq: unchanged[1] === undefined ? null : Number(unchanged[1]),
    };
  }
  return null;
}

/** Appends the footer after a blank line. */
export function appendReplyFooter(body: string, footer: ReplyFooter | null): string {
  return footer ? `${body.trimEnd()}\n\n${formatReplyFooter(footer)}` : body;
}

/** Splits a recognised footer off the end of a message body. */
export function splitReplyFooter(body: string): { body: string; footer: ReplyFooter | null } {
  const match = /\n\n([^\n]+)\s*$/.exec(body);
  const footer = match?.[1] ? parseReplyFooter(match[1]) : null;
  if (!footer || match === null) return { body, footer: null };
  return { body: body.slice(0, match.index).trimEnd(), footer };
}
