import { renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, afterEach, vi } from 'vitest';

import type { DiffFile, DiffResponse } from '../../types/diff';

import { getFileElementId } from '../utils/domUtils';

import { useLazyDiffRendering } from './useLazyDiffRendering';

function renderLazyDiffRendering(container: HTMLElement | null) {
  return renderHook(() =>
    useLazyDiffRendering({
      diffData: null,
      diffScrollContainerRef: { current: container },
      setDiffData: () => {},
    }),
  );
}

function stubRect(element: HTMLElement, top: number) {
  element.getBoundingClientRect = () =>
    ({
      top,
      bottom: top + 100,
      left: 0,
      right: 0,
      width: 0,
      height: 100,
    }) as DOMRect;
}

describe('useLazyDiffRendering', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  describe('isFileScrolledPastContainerTop', () => {
    const filePath = 'src/example.ts';

    function setup(containerTop: number, targetTop: number) {
      const container = document.createElement('div');
      stubRect(container, containerTop);
      const target = document.createElement('div');
      target.id = getFileElementId(filePath);
      stubRect(target, targetTop);
      document.body.appendChild(target);

      return renderLazyDiffRendering(container);
    }

    it('returns true when the file header is scrolled above the container top', () => {
      const { result } = setup(50, 20);
      expect(result.current.isFileScrolledPastContainerTop(filePath)).toBe(true);
    });

    it('returns false when the file header is visible below the container top', () => {
      const { result } = setup(50, 120);
      expect(result.current.isFileScrolledPastContainerTop(filePath)).toBe(false);
    });

    it('returns false when the file header is aligned with the container top', () => {
      const { result } = setup(50, 50);
      expect(result.current.isFileScrolledPastContainerTop(filePath)).toBe(false);
    });

    it('returns false when the scroll container is not available', () => {
      const target = document.createElement('div');
      target.id = getFileElementId(filePath);
      stubRect(target, 0);
      document.body.appendChild(target);

      const { result } = renderLazyDiffRendering(null);
      expect(result.current.isFileScrolledPastContainerTop(filePath)).toBe(false);
    });

    it('returns false when the file element does not exist', () => {
      const container = document.createElement('div');
      stubRect(container, 0);

      const { result } = renderLazyDiffRendering(container);
      expect(result.current.isFileScrolledPastContainerTop('missing/file.ts')).toBe(false);
    });
  });

  describe('scrollFileIntoDiffContainer', () => {
    const makeFile = (path: string): DiffFile => ({
      path,
      status: 'modified',
      additions: 1,
      deletions: 1,
      chunks: [],
    });

    it('scrolls to the file when earlier files are hidden from the diff view', async () => {
      const diffData: DiffResponse = {
        commit: 'abc',
        targetCommitish: 'stdin',
        files: [makeFile('hidden.ts'), makeFile('target.ts')],
      };
      const container = document.createElement('div');
      stubRect(container, 0);
      const scrollTo = vi.fn();
      container.scrollTo = scrollTo;
      // 'hidden.ts' is viewed and hidden: it has no container in the DOM at all.
      const target = document.createElement('div');
      target.id = getFileElementId('target.ts');
      target.dataset.rendered = 'true';
      stubRect(target, 300);
      container.appendChild(target);
      document.body.appendChild(container);

      const { result } = renderHook(() =>
        useLazyDiffRendering({
          diffData,
          diffScrollContainerRef: { current: container },
          setDiffData: () => {},
        }),
      );
      result.current.scrollFileIntoDiffContainer('target.ts');

      await waitFor(() => expect(scrollTo).toHaveBeenCalledWith({ top: 300 }));
    });
  });
});
