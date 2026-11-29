import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import type { DiffFile } from '../../types/diff';

import { getReviewProgress, ReviewProgress } from './ReviewProgress';

const makeFile = (path: string, additions: number, deletions: number): DiffFile => ({
  path,
  status: 'modified',
  additions,
  deletions,
  chunks: [],
});

const files = [makeFile('a.ts', 10, 5), makeFile('b.ts', 80, 20), makeFile('c.ts', 0, 0)];

describe('getReviewProgress', () => {
  it('counts remaining files and lines from unviewed files', () => {
    expect(getReviewProgress(files, new Set(['b.ts']))).toEqual({
      files: { remaining: 2, total: 3 },
      lines: { remaining: 15, total: 115 },
    });
  });
});

describe('ReviewProgress', () => {
  it('shows files and lines left with bars that fill as files are viewed', () => {
    render(<ReviewProgress files={files} viewedFiles={new Set(['b.ts'])} showSparkles={false} />);

    expect(screen.getByText('2 / 3 files left')).toBeInTheDocument();
    expect(screen.getByText('15 / 115 lines left')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Files reviewed' })).toHaveAttribute(
      'aria-valuenow',
      '33',
    );
    expect(screen.getByRole('progressbar', { name: 'Lines reviewed' })).toHaveAttribute(
      'aria-valuenow',
      '87',
    );
  });

  it('starts empty and red when nothing is viewed', () => {
    render(<ReviewProgress files={files} viewedFiles={new Set()} showSparkles={false} />);

    const bar = screen.getByRole('progressbar', { name: 'Files reviewed' });
    expect(bar).toHaveAttribute('aria-valuenow', '0');
    const fill = bar.firstElementChild as HTMLElement;
    expect(fill.style.width).toBe('0%');
    expect(fill.style.backgroundColor).toBe('var(--color-github-danger)');
  });

  it('is full and green once every file is viewed', () => {
    render(
      <ReviewProgress
        files={files}
        viewedFiles={new Set(['a.ts', 'b.ts', 'c.ts'])}
        showSparkles={false}
      />,
    );

    expect(screen.getByText('All diffs difit-ed!')).toBeInTheDocument();
    expect(screen.getByText('0 / 115 lines left')).toBeInTheDocument();
    const fill = screen.getByRole('progressbar', { name: 'Lines reviewed' })
      .firstElementChild as HTMLElement;
    expect(fill.style.width).toBe('100%');
    expect(fill.style.backgroundColor).toBe('var(--color-github-accent)');
  });

  it('treats a diff without changed lines as fully reviewed line-wise', () => {
    render(
      <ReviewProgress
        files={[makeFile('c.ts', 0, 0)]}
        viewedFiles={new Set()}
        showSparkles={false}
      />,
    );

    expect(screen.getByText('0 / 0 lines left')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Lines reviewed' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
  });
});
