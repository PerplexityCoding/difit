import { describe, expect, it } from 'vitest';

import {
  appendReplyFooter,
  formatReplyFooter,
  parseReplyFooter,
  splitReplyFooter,
  type ReplyFooter,
} from './claudeReplyFooter.js';

describe('reply footer', () => {
  const cases: Array<[ReplyFooter, string]> = [
    [
      { kind: 'snapshot', seq: 5, sha: 'a1b2c3d', from: { seq: 4, sha: '9f8e7d6' } },
      'difit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6',
    ],
    [
      { kind: 'snapshot', seq: 1, sha: 'a1b2c3d', from: { seq: null, sha: 'e07c1f2' } },
      'difit snapshot #1 · a1b2c3d · from HEAD · e07c1f2',
    ],
    [{ kind: 'unchanged', sinceSeq: 4 }, 'difit: no file changes since #4'],
    [{ kind: 'unchanged', sinceSeq: null }, 'difit: no file changes'],
  ];

  it.each(cases)('formats and parses %j', (footer, text) => {
    expect(formatReplyFooter(footer)).toBe(text);
    expect(parseReplyFooter(text)).toEqual(footer);
  });

  it('does not match ordinary text', () => {
    expect(parseReplyFooter('difit snapshot #5 is nice')).toBeNull();
    expect(parseReplyFooter('no file changes')).toBeNull();
    expect(parseReplyFooter('difit snapshot #5 · XYZ · from #4 · 9f8e7d6')).toBeNull();
  });

  it('round-trips through append and split', () => {
    const footer = cases[0]![0];
    const body = appendReplyFooter('Renamed it.\n', footer);
    expect(body).toBe('Renamed it.\n\ndifit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6');
    expect(splitReplyFooter(body)).toEqual({ body: 'Renamed it.', footer });
    expect(appendReplyFooter('x', null)).toBe('x');
  });

  it('leaves a body without a footer alone', () => {
    expect(splitReplyFooter('Just an answer.\n\nSecond paragraph.')).toEqual({
      body: 'Just an answer.\n\nSecond paragraph.',
      footer: null,
    });
    // A footer-looking line without the blank line before it is not a footer.
    expect(splitReplyFooter('difit: no file changes').footer).toBeNull();
  });
});
