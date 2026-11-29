import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { ClaudeConnectionState } from '../../../types/claudeReplies.js';

import { LAUNCH, makeConnection } from './claudeTestFixtures';
import { ClaudeRepliesProvider } from './ClaudeRepliesContext';
import { SendToClaudeButton } from './SendToClaudeButton';
import type { ClaudeRepliesValue, ClaudeSendResult } from './useClaudeReplies';

function value(overrides: Partial<ClaudeRepliesValue> = {}): ClaudeRepliesValue {
  return {
    available: true,
    connection: makeConnection(true),
    unsentCount: 3,
    viewFor: () => ({ kind: 'unsent', note: null }),
    sendAll: vi.fn<() => Promise<ClaudeSendResult>>().mockResolvedValue({
      ok: true,
      response: { requestIds: ['r1-1'], sent: ['a', 'b', 'c'], skipped: [] },
    }),
    queueFollowup: vi.fn(),
    ...overrides,
  };
}

function renderButton(claude: ClaudeRepliesValue) {
  return render(
    <ClaudeRepliesProvider value={claude} onSelectDiff={vi.fn()}>
      <SendToClaudeButton />
    </ClaudeRepliesProvider>,
  );
}

describe('SendToClaudeButton', () => {
  it('renders nothing without a provider or when unavailable', () => {
    const { container, rerender } = render(<SendToClaudeButton />);
    expect(container).toBeEmptyDOMElement();

    rerender(
      <ClaudeRepliesProvider
        value={value({ available: false, connection: null })}
        onSelectDiff={vi.fn()}
      >
        <SendToClaudeButton />
      </ClaudeRepliesProvider>,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the connected pill with the active bridge and the count', () => {
    renderButton(value());
    expect(screen.getByText('Claude (~/proj · 1a2b3c4d)')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Send to Claude (3)' });
    expect(button).toBeEnabled();
  });

  it('is disabled and reads "Send to Claude" with nothing unsent', () => {
    renderButton(value({ unsentCount: 0 }));
    expect(screen.getByRole('button', { name: 'Send to Claude' })).toBeDisabled();
  });

  it('is disabled when not connected, with the launch command in the tooltip', async () => {
    const user = userEvent.setup();
    renderButton(value({ connection: makeConnection(false) }));
    expect(screen.getByText('not connected')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send to Claude (3)' })).toBeDisabled();

    await user.hover(screen.getByTestId('claude-send-disabled-wrapper'));
    expect(await screen.findByText(LAUNCH)).toBeInTheDocument();
    expect(screen.getByText('(difit mcp install sets it up)')).toBeInTheDocument();
  });

  it('lists active and standby bridges in the pill tooltip', async () => {
    const user = userEvent.setup();
    const base = makeConnection(true);
    const active = base.bridges[0];
    if (!active) throw new Error('fixture');
    const connection: ClaudeConnectionState = {
      ...base,
      bridges: [{ ...active, id: 'b0', active: false, label: '~/proj · 9f9f9f9f' }, active],
    };
    renderButton(value({ connection }));

    await user.hover(screen.getByLabelText('Claude connected'));
    expect(await screen.findByText(/^active: ~\/proj · 1a2b3c4d/)).toBeInTheDocument();
    expect(screen.getByText(/^standby: ~\/proj · 9f9f9f9f/)).toBeInTheDocument();
  });

  it('sends on click and shows the result inline', async () => {
    const user = userEvent.setup();
    const claude = value();
    renderButton(claude);

    await user.click(screen.getByRole('button', { name: 'Send to Claude (3)' }));
    expect(claude.sendAll).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole('status')).toHaveTextContent('sent 3 threads');
  });

  it('shows a failed send inline', async () => {
    const user = userEvent.setup();
    const claude = value({
      sendAll: vi.fn<() => Promise<ClaudeSendResult>>().mockResolvedValue({
        ok: false,
        error: 'Claude is not connected',
      }),
    });
    renderButton(claude);

    await user.click(screen.getByRole('button', { name: 'Send to Claude (3)' }));
    expect(await screen.findByRole('status')).toHaveTextContent('Claude is not connected');
  });

  it('hides the inline result after a few seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderButton(value());
      await user.click(screen.getByRole('button', { name: 'Send to Claude (3)' }));
      expect(await screen.findByRole('status')).toBeInTheDocument();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_100);
      });
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
