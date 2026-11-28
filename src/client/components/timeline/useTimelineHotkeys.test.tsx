import { fireEvent, render, screen } from '@testing-library/react';
import { HotkeysProvider } from 'react-hotkeys-hook';
import { describe, expect, it, vi } from 'vitest';

import { useTimelineHotkeys } from './useTimelineHotkeys';

function Harness({ onStep, enabled }: { onStep: (delta: -1 | 1) => void; enabled?: boolean }) {
  useTimelineHotkeys(onStep, enabled);
  return <input aria-label="Comment" />;
}

function renderHarness(enabled?: boolean) {
  const onStep = vi.fn();
  render(
    <HotkeysProvider initiallyActiveScopes={['navigation']}>
      <Harness onStep={onStep} enabled={enabled} />
    </HotkeysProvider>,
  );
  return onStep;
}

const press = (target: Element, key: string) => {
  fireEvent.keyDown(target, { key, shiftKey: true });
  fireEvent.keyUp(target, { key, shiftKey: true });
};

describe('useTimelineHotkeys', () => {
  it('steps older on `<` and newer on `>`', () => {
    const onStep = renderHarness();

    press(document.body, '<');
    press(document.body, '>');

    expect(onStep.mock.calls).toEqual([[-1], [1]]);
  });

  it('does not fire while a text input is focused', () => {
    const onStep = renderHarness();
    const input = screen.getByRole('textbox', { name: 'Comment' });
    input.focus();

    press(input, '<');
    press(input, '>');

    expect(onStep).not.toHaveBeenCalled();
  });

  it('does not fire when disabled', () => {
    const onStep = renderHarness(false);

    press(document.body, '<');
    expect(onStep).not.toHaveBeenCalled();
  });
});
