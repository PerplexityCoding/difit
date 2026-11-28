import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import type { TimelinePoint } from '../../../types/localHistory.js';

import { commitPoint, livePoint, sha, snapshotPoint } from './timelineFixtures';
import type { TimelineSelectionState } from './timelineSelection';
import { TimelineTrack } from './TimelineTrack';

const MERGE_BASE = sha('0a');
const HEAD = sha('1b');
const S1 = sha('2c');
const S2 = sha('3d');
const S3 = sha('4e');
const NOW = Date.parse('2026-11-28T11:10:00.000Z');

const POINTS: TimelinePoint[] = [
  commitPoint(MERGE_BASE, sha('9'), { isMergeBase: true, subject: 'base commit' }),
  commitPoint(HEAD, MERGE_BASE, { isHead: true, subject: 'fix login' }),
  snapshotPoint(S1, 1, HEAD, { label: 'first try', createdAt: '2026-11-28T10:40:00.000Z' }),
  snapshotPoint(S2, 2, HEAD, { label: null, trigger: 'prompt' }),
  snapshotPoint(S3, 3, HEAD, { label: 'add tests', createdAt: '2026-11-28T11:09:00.000Z' }),
  livePoint(),
];

function renderTrack(
  selection: TimelineSelectionState = { kind: 'none' },
  extra: Partial<Parameters<typeof TimelineTrack>[0]> = {},
) {
  const onSelect = vi.fn();
  render(
    <TimelineTrack
      points={POINTS}
      selection={selection}
      label="History"
      now={NOW}
      onSelect={onSelect}
      {...extra}
    />,
  );
  return { onSelect, options: screen.getAllByRole('option') };
}

describe('TimelineTrack', () => {
  it('renders a listbox of points, newest on top', () => {
    const { options } = renderTrack();

    const listbox = screen.getByRole('listbox', { name: 'History' });
    expect(listbox).toHaveAttribute('aria-multiselectable', 'true');
    expect(options.map((option) => option.dataset.pointId)).toEqual(
      [...POINTS].reverse().map((point) => point.id),
    );
  });

  it('labels each kind of point', () => {
    const { options } = renderTrack();
    const [live, s3, s2, s1, head, base] = options;

    expect(live).toHaveTextContent('live');
    expect(s3).toHaveTextContent('#3 add tests');
    expect(s3).toHaveTextContent('1m');
    expect(s2).toHaveTextContent('#2 (your edits)');
    expect(s1).toHaveTextContent('30m');
    expect(head).toHaveTextContent('HEAD');
    expect(head).toHaveTextContent('fix login');
    expect(base).toHaveTextContent('(merge-base)');
    expect(head).toHaveAccessibleName(/HEAD/);
  });

  it('draws snapshots hollow, prompt snapshots dashed, and commits filled', () => {
    const { options } = renderTrack();
    const glyph = (index: number) => options[index]?.querySelector('[data-glyph]');

    expect(glyph(0)?.getAttribute('data-glyph')).toBe('live');
    expect(glyph(1)?.className).toContain('border-solid');
    expect(glyph(2)?.className).toContain('border-dashed');
    expect(glyph(4)?.className).toContain('bg-github-text-primary');
    expect(glyph(5)?.className).toContain('rotate-45');
  });

  it('dims the live point when it has no changes and badges its warning', () => {
    render(
      <TimelineTrack
        points={[
          commitPoint(HEAD, null, { isHead: true }),
          livePoint({ sameAsPrevious: true, warning: 'too many untracked files' }),
        ]}
        selection={{ kind: 'none' }}
        label="History"
        now={NOW}
        onSelect={vi.fn()}
      />,
    );
    const live = screen.getAllByRole('option')[0];

    expect(live).toHaveClass('opacity-50');
    expect(live).toHaveTextContent('live (no changes)');
    expect(live).toHaveTextContent('⚠');
    expect(live).toHaveAccessibleName(/warning: too many untracked files/);
  });

  it('marks a single selection and the point it is diffed against', () => {
    const { options } = renderTrack({ kind: 'single', pointId: S3 });

    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(options[1]?.dataset.highlight).toBe('selected');
    expect(options[2]?.dataset.highlight).toBe('from');
    expect(options[2]).toHaveAttribute('aria-selected', 'false');
  });

  it('emphasises both range endpoints and tints the segment between them', () => {
    const { options } = renderTrack({ kind: 'range', anchorId: S3, otherId: S1 });

    expect(options.map((option) => option.dataset.highlight)).toEqual([
      'none',
      'selected',
      'in-range',
      'selected',
      'none',
      'none',
    ]);
    expect(
      options.filter((option) => option.getAttribute('aria-selected') === 'true'),
    ).toHaveLength(2);
  });

  it('shows the omitted-commits marker at the bottom', () => {
    renderTrack({ kind: 'none' }, { omittedCommits: 12 });
    expect(screen.getByText('+12 older')).toBeInTheDocument();
  });

  it('reports plain and modifier clicks', () => {
    const { onSelect, options } = renderTrack();

    fireEvent.click(options[1]!);
    fireEvent.click(options[3]!, { ctrlKey: true });
    fireEvent.click(options[4]!, { metaKey: true });

    expect(onSelect.mock.calls).toEqual([
      [S3, false],
      [S1, true],
      [HEAD, true],
    ]);
  });

  it('uses a roving tabindex moved by the arrow keys', () => {
    const { onSelect, options } = renderTrack({ kind: 'single', pointId: S2 });

    expect(options.filter((option) => option.tabIndex === 0).map((o) => o.dataset.pointId)).toEqual(
      [S2],
    );

    fireEvent.keyDown(options[2]!, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(options[1]);
    expect(options[1]?.tabIndex).toBe(0);
    expect(options[2]?.tabIndex).toBe(-1);

    fireEvent.keyDown(options[1]!, { key: 'End' });
    expect(document.activeElement).toBe(options[5]);

    fireEvent.keyDown(options[5]!, { key: 'Enter' });
    fireEvent.keyDown(options[5]!, { key: 'Enter', ctrlKey: true });
    expect(onSelect.mock.calls).toEqual([
      [MERGE_BASE, false],
      [MERGE_BASE, true],
    ]);
  });

  it('renders only glyphs when collapsed', () => {
    const { options } = renderTrack({ kind: 'none' }, { collapsed: true, omittedCommits: 3 });

    expect(options[1]).not.toHaveTextContent('add tests');
    expect(options[1]?.querySelector('[data-glyph]')).not.toBeNull();
    expect(screen.queryByText('+3 older')).not.toBeInTheDocument();
  });

  it('pulses new points', () => {
    const { options } = renderTrack({ kind: 'none' }, { newPointIds: new Set([S3]) });

    expect(within(options[1]!).getByTestId('timeline-point-pulse')).toBeInTheDocument();
    expect(within(options[2]!).queryByTestId('timeline-point-pulse')).not.toBeInTheDocument();
  });

  describe('tooltips', () => {
    it('shows the sha, label, trigger and click hint of a snapshot', async () => {
      const { options } = renderTrack();
      fireEvent.mouseEnter(options[1]!);

      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent(`#3 · ${S3.slice(0, 7)} · end of a Claude turn`);
      expect(tooltip).toHaveTextContent('#3 add tests');
      expect(tooltip).toHaveTextContent('click: #2 → #3 · ctrl/⌘-click: range');
    });

    it('names the parent of the oldest commit', async () => {
      const { options } = renderTrack();
      fireEvent.mouseEnter(options[5]!);

      const tooltip = await screen.findByRole('tooltip');
      expect(tooltip).toHaveTextContent('base commit');
      expect(tooltip).toHaveTextContent(
        `click: ${sha('9').slice(0, 7)} → ${MERGE_BASE.slice(0, 7)}`,
      );
    });

    it('names the empty tree for a root commit and shows the live warning', async () => {
      render(
        <TimelineTrack
          points={[
            commitPoint(HEAD, null, { isHead: true }),
            livePoint({ warning: 'untracked files are not shown' }),
          ]}
          selection={{ kind: 'none' }}
          label="History"
          now={NOW}
          onSelect={vi.fn()}
        />,
      );
      const [live, root] = screen.getAllByRole('option');

      fireEvent.mouseEnter(root!);
      expect(await screen.findByRole('tooltip')).toHaveTextContent('click: empty tree →');
      fireEvent.mouseLeave(root!);
      await waitFor(() => expect(screen.queryByRole('tooltip')).not.toBeInTheDocument());

      fireEvent.mouseEnter(live!);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(
        '⚠ untracked files are not shown',
      );
    });
  });
});
