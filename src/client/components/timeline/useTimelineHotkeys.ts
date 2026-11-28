import { useHotkeys } from 'react-hotkeys-hook';

const hotkeyOptions = {
  scopes: 'navigation',
  enableOnFormTags: false,
  preventDefault: true,
  // Match the produced character, like the existing `?`, `[` and `]` shortcuts.
  useKey: true,
  // `>` is the library's default sequence separator ("g>i"); use one no key produces.
  sequenceSplitKey: '\u0000',
};

/** `<` steps the timeline selection to the older point, `>` to the newer one. */
export function useTimelineHotkeys(onStep: (delta: -1 | 1) => void, enabled = true): void {
  useHotkeys('<', () => onStep(-1), { ...hotkeyOptions, enabled }, [onStep, enabled]);
  useHotkeys('>', () => onStep(1), { ...hotkeyOptions, enabled }, [onStep, enabled]);
}
