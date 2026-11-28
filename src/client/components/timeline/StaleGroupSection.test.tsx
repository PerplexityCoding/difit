import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { StaleGroupSection, staleGroupPoints } from './StaleGroupSection';
import { sha, snapshotInfo, staleGroup } from './timelineFixtures';

const OLD_HEAD = sha('7f');
const GROUP = staleGroup(OLD_HEAD, [
  snapshotInfo(sha('a1'), 1, OLD_HEAD, { label: 'first' }),
  snapshotInfo(sha('b2'), 2, OLD_HEAD, { label: 'second' }),
]);
const NOW = Date.parse('2026-11-28T11:00:00.000Z');

function renderSection(props: Partial<Parameters<typeof StaleGroupSection>[0]> = {}) {
  const handlers = {
    onToggle: vi.fn(),
    onSelect: vi.fn(),
    onDelete: vi.fn(async () => true),
  };
  render(
    <StaleGroupSection
      group={GROUP}
      points={staleGroupPoints(GROUP)}
      selection={{ kind: 'none' }}
      expanded={false}
      now={NOW}
      {...handlers}
      {...props}
    />,
  );
  return handlers;
}

describe('StaleGroupSection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the old HEAD, the count, the subject and the expiry while collapsed', () => {
    renderSection();

    const toggle = screen.getByRole('button', { name: /previous HEAD 7f7f7f7 \(2\)/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/“wip: login” · expires in 6d/)).toBeInTheDocument();
    expect(screen.queryByRole('option')).not.toBeInTheDocument();
  });

  it('toggles and, when expanded, shows selectable points', () => {
    const { onToggle, onSelect } = renderSection({ expanded: true });

    fireEvent.click(screen.getByRole('button', { name: /^previous HEAD/ }));
    expect(onToggle).toHaveBeenCalledOnce();

    const options = screen.getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      expect.stringContaining('#2 second'),
      expect.stringContaining('#1 first'),
    ]);
    fireEvent.click(options[1]!);
    expect(onSelect).toHaveBeenCalledWith(sha('a1'), false);
  });

  it('names the unborn group', () => {
    const unborn = staleGroup(null, [snapshotInfo(sha('c3'), 1, null)], { headSubject: null });
    render(
      <StaleGroupSection
        group={unborn}
        points={staleGroupPoints(unborn)}
        selection={{ kind: 'none' }}
        expanded={false}
        now={NOW}
        onToggle={vi.fn()}
        onSelect={vi.fn()}
        onDelete={vi.fn(async () => true)}
      />,
    );
    expect(screen.getByRole('button', { name: /previous HEAD unborn \(1\)/ })).toBeInTheDocument();
  });

  it('deletes the group after confirmation', async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal('confirm', confirm);
    const { onDelete } = renderSection();

    fireEvent.click(
      screen.getByRole('button', { name: 'Delete the snapshots of previous HEAD 7f7f7f7' }),
    );

    expect(confirm).toHaveBeenCalledWith('Delete 2 snapshots taken on previous HEAD 7f7f7f7?');
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(OLD_HEAD));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does nothing when the confirmation is declined', () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => false),
    );
    const { onDelete } = renderSection();

    fireEvent.click(screen.getByRole('button', { name: /Delete the snapshots/ }));
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('reports a failed delete', async () => {
    vi.stubGlobal(
      'confirm',
      vi.fn(() => true),
    );
    renderSection({ onDelete: vi.fn(async () => false) });

    fireEvent.click(screen.getByRole('button', { name: /Delete the snapshots/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not delete');
  });
});
