import { describe, expect, it } from 'vitest';

import type { DiffSelection } from '../../types/diff.js';
import { getDiffSelectionKey } from '../../utils/diffSelection.js';

import { parseDiffSelectionKey } from './selection-key.js';

describe('parseDiffSelectionKey', () => {
  const selections: DiffSelection[] = [
    { baseCommitish: 'a1b2c3d', targetCommitish: '9f8e7d6' },
    { baseCommitish: 'HEAD', targetCommitish: '.' },
    { baseCommitish: 'HEAD', targetCommitish: 'staged' },
    { baseCommitish: 'staged', targetCommitish: 'working' },
    { baseCommitish: 'stdin', targetCommitish: 'stdin' },
    { baseCommitish: 'main', targetCommitish: 'feat/x', baseMode: 'merge-base' },
    { baseCommitish: '', targetCommitish: '' },
  ];

  it.each(selections)('round-trips %j', (selection) => {
    expect(parseDiffSelectionKey(getDiffSelectionKey(selection))).toEqual(selection);
  });

  it('rejects malformed keys', () => {
    expect(parseDiffSelectionKey('a:b')).toBeNull();
    expect(parseDiffSelectionKey('a:b:c:direct')).toBeNull();
    expect(parseDiffSelectionKey('a:b:sideways')).toBeNull();
  });
});
