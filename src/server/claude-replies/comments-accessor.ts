/**
 * difit fork (claude replies): the `ClaudeCommentsAccessor` over the comment
 * sessions of `server.ts`, so the wiring there stays a few lines.
 */
import type {
  DiffCommentMessage,
  DiffCommentThread,
  DiffResponse,
  DiffSelection,
} from '../../types/diff.js';
import { mergeCommentThreads } from '../../utils/commentImports.js';
import { getDiffSelectionKey } from '../../utils/diffSelection.js';

import type { ClaudeCommentsAccessor } from './routes.js';
import { parseDiffSelectionKey } from './selection-key.js';

export function createCommentsAccessor(deps: {
  /** `commentSessions`, keyed by `getDiffSelectionKey`. */
  sessions: ReadonlyMap<string, { threads: DiffCommentThread[] }>;
  /** `updateCommentSession`: stores the threads, bumps the version and broadcasts `commentsChanged`. */
  update: (selection: DiffSelection, threads: DiffCommentThread[]) => boolean;
  getDiff: (selection: DiffSelection, contextLines?: number) => Promise<DiffResponse>;
}): ClaudeCommentsAccessor {
  const entries = () =>
    [...deps.sessions.entries()].flatMap(([key, session]) => {
      const selection = parseDiffSelectionKey(key);
      return selection ? session.threads.map((thread) => ({ selection, thread })) : [];
    });

  return {
    findThread: (threadId) => entries().find((entry) => entry.thread.id === threadId) ?? null,
    listThreads: entries,
    appendMessage(threadId: string, message: DiffCommentMessage) {
      for (const [key, session] of deps.sessions) {
        const selection = parseDiffSelectionKey(key);
        if (!selection || !session.threads.some((t) => t.id === threadId)) continue;
        deps.update(
          selection,
          session.threads.map((thread) =>
            thread.id === threadId
              ? {
                  ...thread,
                  updatedAt: message.updatedAt,
                  messages: [...thread.messages, message],
                }
              : thread,
          ),
        );
        return true;
      }
      return false;
    },
    mergeThreads(selection, threads) {
      const current = deps.sessions.get(getDiffSelectionKey(selection))?.threads ?? [];
      const merged = mergeCommentThreads(current, threads).threads;
      deps.update(selection, merged);
      return merged;
    },
    getDiff: deps.getDiff,
  };
}
