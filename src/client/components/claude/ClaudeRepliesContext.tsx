/**
 * difit fork (claude replies): hands the `useClaudeReplies` value and App's
 * diff selection callback to the header button, the thread badges and the
 * snapshot links, so `CommentThreadCard` needs no new props. Without a
 * provider (tests, other hosts) every consumer renders nothing extra.
 */
import { createContext, useContext, useMemo, type ReactNode } from 'react';

import type { DiffSelection } from '../../../types/diff.js';

import type { ClaudeRepliesValue } from './useClaudeReplies';

export interface ClaudeRepliesContextValue extends ClaudeRepliesValue {
  /** App's `handleRevisionChange`. */
  onSelectDiff: (selection: DiffSelection) => void;
}

const ClaudeRepliesContext = createContext<ClaudeRepliesContextValue | null>(null);

export function ClaudeRepliesProvider({
  value,
  onSelectDiff,
  children,
}: {
  value: ClaudeRepliesValue;
  onSelectDiff: (selection: DiffSelection) => void;
  children: ReactNode;
}) {
  const contextValue = useMemo(() => ({ ...value, onSelectDiff }), [value, onSelectDiff]);
  return (
    <ClaudeRepliesContext.Provider value={contextValue}>{children}</ClaudeRepliesContext.Provider>
  );
}

export function useClaudeRepliesContext(): ClaudeRepliesContextValue | null {
  return useContext(ClaudeRepliesContext);
}
