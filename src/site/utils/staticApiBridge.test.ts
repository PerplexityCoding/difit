import { afterEach, describe, expect, it } from 'vitest';

import type { StaticDiffDataset } from '../types/staticDiff';

import { installStaticApiBridge, type StaticApiBridge } from './staticApiBridge';

const dataset: StaticDiffDataset = {
  repository: 'example/repo',
  initialRevisionId: null,
  revisions: [],
  diffs: {},
  blobs: {},
};

describe('installStaticApiBridge', () => {
  let bridge: StaticApiBridge | undefined;

  afterEach(() => {
    bridge?.restore();
    bridge = undefined;
  });

  it.each([
    ['GET', '/api/timeline'],
    ['POST', '/api/snapshots'],
    ['DELETE', `/api/snapshots/groups/${'a'.repeat(40)}`],
  ])('answers %s %s with 404 (no local history)', async (method, path) => {
    bridge = installStaticApiBridge(dataset);
    const response = await window.fetch(path, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Local history is disabled in static mode' });
  });

  it.each([
    ['GET', '/api/claude/session'],
    ['GET', '/api/claude/state'],
    ['POST', '/api/claude/send'],
  ])('answers %s %s with 404 (no Claude replies)', async (method, path) => {
    bridge = installStaticApiBridge(dataset);
    const response = await window.fetch(path, { method });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Claude replies are disabled in static mode' });
  });
});
