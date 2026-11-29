/**
 * difit fork (claude replies): the footer the server appends to a `Claude`
 * reply, rendered under the message. A snapshot footer becomes a button that
 * shows the diff of that one fix (`#4 → #5`); "no file changes" stays muted
 * text.
 */
import type { DiffCommentMessage } from '../../../types/diff.js';
import { splitReplyFooter, type ReplyFooter } from '../../../utils/claudeReplyFooter.js';
import { isClaudeAuthor } from '../../../utils/claudeThreadRules.js';
import { createDiffSelection } from '../../../utils/diffSelection.js';

import { useClaudeRepliesContext } from './ClaudeRepliesContext';

/** The body to render and the footer to show under it; only `Claude` messages have one. */
export function splitClaudeFooter(message: DiffCommentMessage): {
  body: string;
  footer: ReplyFooter | null;
} {
  return isClaudeAuthor(message.author)
    ? splitReplyFooter(message.body)
    : { body: message.body, footer: null };
}

export function SnapshotRefLink({ footer }: { footer: ReplyFooter }) {
  const claude = useClaudeRepliesContext();

  if (footer.kind === 'unchanged') {
    return (
      <div className="mt-1 text-xs text-github-text-muted">
        {footer.sinceSeq === null ? 'no file changes' : `no file changes since #${footer.sinceSeq}`}
      </div>
    );
  }

  const from = footer.from.seq === null ? 'HEAD' : `#${footer.from.seq}`;
  const text = `↳ ${from} → #${footer.seq}`;
  const title = `Show the diff of this fix: ${from} (${footer.from.sha}) → snapshot #${footer.seq} (${footer.sha})`;
  const onSelectDiff = claude?.onSelectDiff;

  if (!onSelectDiff) {
    return (
      <div className="mt-1 font-mono text-xs text-github-text-secondary" title={title}>
        {text}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={(event) => {
        event.stopPropagation();
        onSelectDiff(createDiffSelection(footer.from.sha, footer.sha));
      }}
      className="mt-1 inline-flex cursor-pointer items-center rounded border border-github-border bg-github-bg-secondary px-1.5 py-0.5 font-mono text-xs text-github-accent transition-colors hover:bg-github-bg-primary"
      title={title}
      aria-label={`Show the diff of snapshot #${footer.seq}`}
    >
      {text}
    </button>
  );
}
