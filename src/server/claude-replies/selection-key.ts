/**
 * difit fork (claude replies): inverse of `getDiffSelectionKey`
 * (`base:target:mode`). Commitishes accepted by the diff API never contain `:`.
 */
import type { DiffSelection } from '../../types/diff.js';
import { createDiffSelection } from '../../utils/diffSelection.js';

export function parseDiffSelectionKey(key: string): DiffSelection | null {
  const parts = key.split(':');
  if (parts.length !== 3) return null;
  const [base = '', target = '', mode] = parts;
  if (mode !== 'direct' && mode !== 'merge-base') return null;
  return createDiffSelection(base, target, mode === 'merge-base' ? 'merge-base' : undefined);
}
