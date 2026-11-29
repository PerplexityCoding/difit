import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { DiffFile } from '../../types/diff';
import type { SizeStatsResponse } from '../../types/diffStats';
import { DEFAULT_STATS_SETTINGS } from '../utils/diffStats';

import { DiffStatsModal } from './DiffStatsModal';

function makeFile(path: string, added: string[], removed: string[] = []): DiffFile {
  return {
    path,
    status: 'modified',
    additions: added.length,
    deletions: removed.length,
    chunks: [
      {
        header: '@@',
        oldStart: 1,
        oldLines: removed.length,
        newStart: 1,
        newLines: added.length,
        lines: [
          ...removed.map((content) => ({ type: 'delete' as const, content })),
          ...added.map((content) => ({ type: 'add' as const, content })),
        ],
      },
    ],
  };
}

const files = [
  makeFile('packages/site/src/app.ts', ['abcd', 'ef'], ['x']),
  makeFile('packages/site/src/app.spec.ts', ['123']),
  makeFile('packages/api-client/index.ts', ['1']),
  makeFile('README.md', ['hello world']),
];

const sizeResponse: SizeStatsResponse = {
  minifyAvailable: true,
  files: [
    {
      path: 'packages/site/src/app.ts',
      old: { bytes: 1000, gzip: 400, minGzip: 300 },
      new: { bytes: 3000, gzip: 900, minGzip: 600 },
    },
    {
      path: 'packages/site/src/app.spec.ts',
      old: { bytes: 500, gzip: 200, minGzip: 150 },
      new: { bytes: 600, gzip: 250, minGzip: 180 },
    },
    {
      path: 'packages/api-client/index.ts',
      old: { bytes: 100, gzip: 90, minGzip: 80 },
      new: { bytes: 100, gzip: 90, minGzip: 80 },
    },
    {
      path: 'README.md',
      old: { bytes: 200, gzip: 150, minGzip: null },
      new: { bytes: 211, gzip: 155, minGzip: null },
    },
  ],
};

function renderModal(overrides: Partial<React.ComponentProps<typeof DiffStatsModal>> = {}) {
  const props: React.ComponentProps<typeof DiffStatsModal> = {
    isOpen: true,
    onClose: vi.fn(),
    files,
    settings: DEFAULT_STATS_SETTINGS,
    sizeStatsQuery: 'ignoreWhitespace=true',
    reloadKey: 0,
    onNavigateToFile: vi.fn(),
    onConfigure: vi.fn(),
    ...overrides,
  };
  render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <DiffStatsModal {...props} />
    </HotkeysProvider>,
  );
  return props;
}

function sizeTable() {
  return screen.getByRole('table', { name: 'Size of the changed files' });
}

function sizeRowText(label: string): string {
  const row = within(sizeTable()).getByText(label).closest('tr') as HTMLElement;
  return (row.textContent ?? '').replace(/\s+/g, ' ');
}

describe('DiffStatsModal', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response(JSON.stringify(sizeResponse), { status: 200 }))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows line, character and size totals for the whole diff', async () => {
    renderModal();

    expect(fetch).toHaveBeenCalledWith(
      '/api/size-stats?ignoreWhitespace=true',
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    const charactersCard = screen.getByText('Characters').parentElement as HTMLElement;
    // Net first, colored by its sign, then the breakdown.
    expect(charactersCard.textContent).toContain('+20(+21 −1)');
    expect(within(charactersCard).getByText('+20')).toHaveClass('text-github-accent');

    await waitFor(() => {
      expect(within(sizeTable()).getByText('1.80 kB')).toBeInTheDocument();
    });
    expect(sizeRowText('Raw')).toContain('1.80 kB3.91 kB+2.11 kB(+2.11 kB −0 B)');
    expect(sizeRowText('Min + gzip')).toContain('+330 B(+330 B −0 B)');
    expect(sizeRowText('Min + gzip')).toContain('3 of 4 files (JS, TS, CSS, JSON)');
  });

  it('filters by file type and by expanded folder', async () => {
    renderModal();
    await waitFor(() => {
      expect(within(sizeTable()).getByText('1.80 kB')).toBeInTheDocument();
    });

    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'code' } });
    expect(sizeRowText('Raw')).toContain('+2.00 kB(+2.00 kB −0 B)');

    const folderSelect = screen.getByLabelText('Folder') as HTMLSelectElement;
    expect([...folderSelect.options].map((option) => option.textContent)).toEqual([
      'All folders (4)',
      'packages/api-client/ (1)',
      'packages/site/ (2)',
      'Elsewhere (1)',
    ]);
    fireEvent.change(folderSelect, { target: { value: 'packages/api-client' } });
    expect(sizeRowText('Raw')).toContain('±0 B(+0 B −0 B)');

    fireEvent.click(screen.getByText('Clear filters'));
    expect(sizeRowText('Raw')).toContain('+2.11 kB(+2.11 kB −0 B)');
  });

  it('colors a net loss in red', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              minifyAvailable: true,
              files: [
                {
                  path: 'README.md',
                  old: { bytes: 5000, gzip: 900, minGzip: null },
                  new: { bytes: 2000, gzip: 600, minGzip: null },
                },
              ],
            }),
          ),
        ),
      ),
    );
    renderModal({ files: [makeFile('README.md', ['a'], ['bbb', 'cc'])] });

    const charactersCard = screen.getByText('Characters').parentElement as HTMLElement;
    expect(within(charactersCard).getByText('−4')).toHaveClass('text-github-danger');
    await waitFor(() => {
      expect(sizeRowText('Raw')).toContain('−3.00 kB(+0 B −3.00 kB)');
    });
  });

  it('tells the user to restart an outdated server', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(new Response('', { status: 404 }))),
    );
    renderModal();
    expect(await screen.findByText(/Restart difit to see sizes/)).toBeInTheDocument();
  });

  it('filters when a breakdown row is clicked and navigates from the file list', async () => {
    const props = renderModal();
    await waitFor(() => {
      expect(within(sizeTable()).getByText('1.80 kB')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: 'By folder' }));
    fireEvent.click(screen.getByText('packages/site/'));
    expect((screen.getByLabelText('Folder') as HTMLSelectElement).value).toBe('packages/site');

    fireEvent.click(screen.getByRole('tab', { name: 'By file' }));
    expect(screen.queryByText('README.md')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('packages/site/src/app.spec.ts'));
    expect(props.onNavigateToFile).toHaveBeenCalledWith('packages/site/src/app.spec.ts');
    expect(props.onClose).toHaveBeenCalled();
  });

  it('explains why sizes are missing for stdin diffs', () => {
    renderModal({ sizeStatsQuery: null });
    expect(fetch).not.toHaveBeenCalled();
    expect(screen.getByText(/diff read from stdin/)).toBeInTheDocument();
  });

  it('opens the settings from the footer', () => {
    const props = renderModal();
    fireEvent.click(screen.getByText('Configure types & folders'));
    expect(props.onConfigure).toHaveBeenCalled();
  });
});
