/**
 * difit fork (claude replies): the status badge in a thread card header.
 * Nothing for a plain unsent thread or a replied one (R6.6).
 */
import type { ClaudeThreadView } from '../../../types/claudeReplies.js';

import { useClaudeRepliesContext } from './ClaudeRepliesContext';

export const STALLED_HINT = 'not picked up: was Claude started with the channels flag? Is it busy?';

interface BadgeSpec {
  text: string;
  title: string;
  tone: 'info' | 'warning' | 'muted';
}

function badgeFor(view: ClaudeThreadView, launchCommand: string): BadgeSpec | null {
  switch (view.kind) {
    case 'sent':
      return view.stalled
        ? { text: '⚠ not picked up', title: `${STALLED_HINT}\n${launchCommand}`, tone: 'warning' }
        : { text: '⏳ sent', title: 'Sent to Claude, waiting for it to pick it up', tone: 'info' };
    case 'working':
      return { text: '✎ Claude is working…', title: 'Claude picked this thread up', tone: 'info' };
    case 'replied':
      return null;
    case 'unsent':
      switch (view.note) {
        case 'disconnected':
          return {
            text: '↺ not sent (Claude disconnected)',
            title: 'Claude disconnected before answering; send it again',
            tone: 'muted',
          };
        case 'edited':
          return {
            text: '↺ edited after sending',
            title: 'You edited the message after it was sent; send it again',
            tone: 'muted',
          };
        case 'send-failed':
          return {
            text: '↺ not sent',
            title: 'Sending to Claude failed; use Send to Claude',
            tone: 'muted',
          };
        case null:
          return null;
      }
  }
}

const TONE_CLASS: Record<BadgeSpec['tone'], string> = {
  info: 'border-github-accent text-github-accent',
  warning: 'border-github-warning text-github-warning',
  muted: 'border-github-text-muted text-github-text-muted',
};

export function ClaudeThreadBadge({ threadId }: { threadId: string }) {
  const claude = useClaudeRepliesContext();
  if (!claude?.available || !claude.connection) return null;
  const spec = badgeFor(claude.viewFor(threadId), claude.connection.launchCommand);
  if (!spec) return null;
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center whitespace-nowrap rounded-full border px-2 text-[10px] font-medium ${TONE_CLASS[spec.tone]}`}
      title={spec.title}
      data-testid="claude-thread-badge"
    >
      {spec.text}
    </span>
  );
}
