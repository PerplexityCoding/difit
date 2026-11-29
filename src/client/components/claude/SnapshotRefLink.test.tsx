import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { ClaudeRepliesProvider } from './ClaudeRepliesContext';
import { makeConnection } from './claudeTestFixtures';
import { SnapshotRefLink, splitClaudeFooter } from './SnapshotRefLink';
import type { ClaudeRepliesValue } from './useClaudeReplies';

const value: ClaudeRepliesValue = {
  available: true,
  connection: makeConnection(true),
  unsentCount: 0,
  viewFor: () => ({ kind: 'replied' }),
  sendAll: vi.fn(),
  queueFollowup: vi.fn(),
};

const message = (author: string, body: string) => ({
  id: 'm1',
  author,
  body,
  createdAt: '',
  updatedAt: '',
});

describe('splitClaudeFooter', () => {
  it('splits the footer off Claude messages only', () => {
    const body = 'Renamed it.\n\ndifit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6';
    expect(splitClaudeFooter(message('Claude', body))).toEqual({
      body: 'Renamed it.',
      footer: { kind: 'snapshot', seq: 5, sha: 'a1b2c3d', from: { seq: 4, sha: '9f8e7d6' } },
    });
    expect(splitClaudeFooter(message('User', body))).toEqual({ body, footer: null });
    expect(splitClaudeFooter(message('Claude', 'plain answer'))).toEqual({
      body: 'plain answer',
      footer: null,
    });
  });
});

describe('SnapshotRefLink', () => {
  it('selects the diff of the fix on click', async () => {
    const user = userEvent.setup();
    const onSelectDiff = vi.fn();
    render(
      <ClaudeRepliesProvider value={value} onSelectDiff={onSelectDiff}>
        <SnapshotRefLink
          footer={{ kind: 'snapshot', seq: 5, sha: 'a1b2c3d', from: { seq: 4, sha: '9f8e7d6' } }}
        />
      </ClaudeRepliesProvider>,
    );
    const link = screen.getByRole('button', { name: 'Show the diff of snapshot #5' });
    expect(link).toHaveTextContent('↳ #4 → #5');
    await user.click(link);
    expect(onSelectDiff).toHaveBeenCalledWith({
      baseCommitish: '9f8e7d6',
      targetCommitish: 'a1b2c3d',
    });
  });

  it('names HEAD as the base of the first snapshot', () => {
    render(
      <ClaudeRepliesProvider value={value} onSelectDiff={vi.fn()}>
        <SnapshotRefLink
          footer={{ kind: 'snapshot', seq: 1, sha: 'a1b2c3d', from: { seq: null, sha: 'e07c1f2' } }}
        />
      </ClaudeRepliesProvider>,
    );
    expect(screen.getByRole('button')).toHaveTextContent('↳ HEAD → #1');
  });

  it('renders "no file changes" footers as muted text', () => {
    const { rerender } = render(<SnapshotRefLink footer={{ kind: 'unchanged', sinceSeq: 4 }} />);
    expect(screen.getByText('no file changes since #4')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<SnapshotRefLink footer={{ kind: 'unchanged', sinceSeq: null }} />);
    expect(screen.getByText('no file changes')).toBeInTheDocument();
  });

  it('is plain text without a provider', () => {
    render(
      <SnapshotRefLink
        footer={{ kind: 'snapshot', seq: 5, sha: 'a1b2c3d', from: { seq: 4, sha: '9f8e7d6' } }}
      />,
    );
    expect(screen.getByText('↳ #4 → #5')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
