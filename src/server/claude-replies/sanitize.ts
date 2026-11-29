/**
 * difit fork (claude replies): escaping for repository text embedded in
 * channel events (R3.6, R9.6). Pure.
 */

// C0/C1 controls except \t and \n, plus bidi marks, embeddings, overrides and isolates.
const CONTROL_PATTERN =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
// Opening or closing tags of the wrapper elements, with optional whitespace.
const WRAPPER_TAG_PATTERN = /<(\s*)(\/?)(\s*)(untrusted_code|diff|channel)(?=[\s>/]|$)/gi;

export function stripControls(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(CONTROL_PATTERN, '');
}

/** `</channel` → `<\/channel`, `<diff` → `<\diff`: embedded text can't open or close a wrapper. */
export function escapeWrapperTags(text: string): string {
  return text.replace(
    WRAPPER_TAG_PATTERN,
    (_match, _ws1: string, slash: string, _ws2: string, name: string) =>
      slash ? `<\\/${name}` : `<\\${name}`,
  );
}

/** Both of the above: apply to code, messages, file paths and author names. */
export function sanitizeEmbedded(text: string): string {
  return escapeWrapperTags(stripControls(text));
}

const AUTHOR_PATTERN = /[^A-Za-z0-9 _.-]/g;

export function sanitizeAuthor(author: string | undefined): string {
  const cleaned = (author ?? '').replace(AUTHOR_PATTERN, '').trim().slice(0, 32).trim();
  return cleaned || 'Unknown';
}

const encoder = new TextEncoder();

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Cuts at a code point boundary so the result is at most `maxBytes` UTF-8 bytes. */
export function truncateBytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (byteLength(text) <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const size = byteLength(char);
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

/** At most `maxLines` lines and `maxBytes` bytes; reports how many lines were left out. */
export function truncateLines(
  text: string,
  maxLines: number,
  maxBytes: number,
): { text: string; truncated: boolean; omittedLines: number } {
  const lines = text.split('\n');
  let kept = lines.slice(0, maxLines);
  const joined = kept.join('\n');
  let result = truncateBytes(joined, maxBytes);
  if (result.truncated && joined[result.text.length] !== '\n') {
    // Drop the partial last line so the excerpt ends on a whole line.
    const cut = result.text.lastIndexOf('\n');
    kept = (cut >= 0 ? result.text.slice(0, cut) : result.text).split('\n');
    result = { text: kept.join('\n'), truncated: true };
  } else if (result.truncated) {
    kept = result.text.split('\n');
  }
  const omittedLines = lines.length - kept.length;
  return { text: result.text, truncated: omittedLines > 0 || result.truncated, omittedLines };
}
