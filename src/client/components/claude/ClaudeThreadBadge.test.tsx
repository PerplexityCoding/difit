import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { ClaudeThreadView } from '../../../types/claudeReplies.js';

import { ClaudeRepliesProvider } from './ClaudeRepliesContext';
import { ClaudeThreadBadge, STALLED_HINT } from './ClaudeThreadBadge';
import { LAUNCH, makeConnection } from './claudeTestFixtures';
import type { ClaudeRepliesValue } from './useClaudeReplies';

function renderBadge(view: ClaudeThreadView, available = true) {
  const value: ClaudeRepliesValue = {
    available,
    connection: available ? makeConnection(true) : null,
    unsentCount: 0,
    viewFor: () => view,
    sendAll: vi.fn(),
    queueFollowup: vi.fn(),
  };
  return render(
    <ClaudeRepliesProvider value={value} onSelectDiff={vi.fn()}>
      <ClaudeThreadBadge threadId="t1" />
    </ClaudeRepliesProvider>,
  );
}

describe('ClaudeThreadBadge', () => {
  it.each<[ClaudeThreadView, string]>([
    [{ kind: 'sent', stalled: false }, '⏳ sent'],
    [{ kind: 'sent', stalled: true }, '⚠ not picked up'],
    [{ kind: 'working' }, '✎ Claude is working…'],
    [{ kind: 'unsent', note: 'disconnected' }, '↺ not sent (Claude disconnected)'],
    [{ kind: 'unsent', note: 'edited' }, '↺ edited after sending'],
    [{ kind: 'unsent', note: 'send-failed' }, '↺ not sent'],
  ])('shows %j as "%s"', (view, text) => {
    renderBadge(view);
    expect(screen.getByTestId('claude-thread-badge')).toHaveTextContent(text);
  });

  it.each<ClaudeThreadView>([{ kind: 'unsent', note: null }, { kind: 'replied' }])(
    'shows nothing for %j',
    (view) => {
      renderBadge(view);
      expect(screen.queryByTestId('claude-thread-badge')).not.toBeInTheDocument();
    },
  );

  it('gives the stalled hint and the launch command in the title', () => {
    renderBadge({ kind: 'sent', stalled: true });
    expect(screen.getByTestId('claude-thread-badge')).toHaveAttribute(
      'title',
      `${STALLED_HINT}\n${LAUNCH}`,
    );
  });

  it('renders nothing when the feature is unavailable or without a provider', () => {
    const { container } = renderBadge({ kind: 'working' }, false);
    expect(container).toBeEmptyDOMElement();
    const bare = render(<ClaudeThreadBadge threadId="t1" />);
    expect(bare.container).toBeEmptyDOMElement();
  });
});
