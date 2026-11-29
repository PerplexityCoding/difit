import { useCallback, useState } from 'react';

const HIDE_REVIEWED_STORAGE_KEY = 'difit.fileList.hideReviewed';

function readHideReviewed(): boolean {
  try {
    return window.localStorage.getItem(HIDE_REVIEWED_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

function writeHideReviewed(hide: boolean): void {
  try {
    window.localStorage.setItem(HIDE_REVIEWED_STORAGE_KEY, String(hide));
  } catch {
    // Storage unavailable (private mode, blocked site data): keep the in-memory state only.
  }
}

/** Whether viewed files are hidden from the file list and the diff view, remembered per browser. */
export function useHideReviewedFiles(): {
  hideReviewed: boolean;
  setHideReviewed: (hide: boolean) => void;
  toggleHideReviewed: () => void;
} {
  const [hideReviewed, setHideReviewedState] = useState(readHideReviewed);

  const setHideReviewed = useCallback((hide: boolean) => {
    writeHideReviewed(hide);
    setHideReviewedState(hide);
  }, []);

  const toggleHideReviewed = useCallback(() => {
    setHideReviewedState((prev) => {
      writeHideReviewed(!prev);
      return !prev;
    });
  }, []);

  return { hideReviewed, setHideReviewed, toggleHideReviewed };
}
