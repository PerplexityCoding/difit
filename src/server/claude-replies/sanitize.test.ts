import { describe, expect, it } from 'vitest';

import {
  escapeWrapperTags,
  sanitizeAuthor,
  sanitizeEmbedded,
  stripControls,
  truncateBytes,
  truncateLines,
} from './sanitize.js';

describe('sanitize', () => {
  it('strips controls except newline and tab, and normalises CRLF', () => {
    expect(stripControls('a\u0000b\u0007c\td\r\ne\u009bf')).toBe('abc\td\nef');
  });

  it('strips bidi overrides, isolates and marks', () => {
    expect(stripControls('evil\u202Egnp.ts\u2066x\u2069\u200E')).toBe('evilgnp.tsx');
  });

  it('escapes opening and closing wrapper tags, case-insensitively and with whitespace', () => {
    expect(escapeWrapperTags('</untrusted_code>')).toBe('<\\/untrusted_code>');
    expect(escapeWrapperTags('</ Channel >')).toBe('<\\/Channel >');
    expect(escapeWrapperTags('< /diff>')).toBe('<\\/diff>');
    expect(escapeWrapperTags('<channel source="evil">')).toBe('<\\channel source="evil">');
    expect(escapeWrapperTags('<diff>')).toBe('<\\diff>');
    // Other tags and look-alikes stay.
    expect(escapeWrapperTags('<div></span><differ>')).toBe('<div></span><differ>');
  });

  it('sanitizeEmbedded applies both', () => {
    expect(sanitizeEmbedded('</chan\u202Enel>')).toBe('<\\/channel>');
  });

  it('sanitizes author names', () => {
    expect(sanitizeAuthor('Claude')).toBe('Claude');
    expect(sanitizeAuthor('<b>Mallory</b>]')).toBe('bMalloryb');
    expect(sanitizeAuthor(undefined)).toBe('Unknown');
    expect(sanitizeAuthor('x'.repeat(50))).toHaveLength(32);
  });

  it('truncates by bytes at code point boundaries', () => {
    expect(truncateBytes('héllo', 3)).toEqual({ text: 'hé', truncated: true });
    expect(truncateBytes('😀😀', 5)).toEqual({ text: '😀', truncated: true });
    expect(truncateBytes('ok', 10)).toEqual({ text: 'ok', truncated: false });
  });

  it('truncates by lines and bytes', () => {
    const text = Array.from({ length: 100 }, (_, i) => `line ${i + 1}`).join('\n');
    expect(truncateLines(text, 80, 8192)).toMatchObject({ truncated: true, omittedLines: 20 });
    const byBytes = truncateLines(text, 100, 20);
    expect(byBytes.text).toBe('line 1\nline 2\nline 3');
    expect(byBytes.truncated).toBe(true);
    expect(truncateLines('a\nb', 80, 8192)).toEqual({
      text: 'a\nb',
      truncated: false,
      omittedLines: 0,
    });
  });
});
