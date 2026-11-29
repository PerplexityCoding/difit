import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useHideReviewedFiles } from './useHideReviewedFiles';

describe('useHideReviewedFiles', () => {
  afterEach(() => {
    window.localStorage.clear();
  });

  it('starts shown and remembers the toggled choice across mounts', () => {
    const first = renderHook(() => useHideReviewedFiles());
    expect(first.result.current.hideReviewed).toBe(false);

    act(() => first.result.current.toggleHideReviewed());
    expect(first.result.current.hideReviewed).toBe(true);
    first.unmount();

    const second = renderHook(() => useHideReviewedFiles());
    expect(second.result.current.hideReviewed).toBe(true);

    act(() => second.result.current.setHideReviewed(false));
    expect(second.result.current.hideReviewed).toBe(false);
    expect(window.localStorage.getItem('difit.fileList.hideReviewed')).toBe('false');
  });
});
