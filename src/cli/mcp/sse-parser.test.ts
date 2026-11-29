import { describe, expect, it } from 'vitest';

import { createSseParser, type SseEvent } from './sse-parser.js';

function parseChunks(chunks: string[]): SseEvent[] {
  const events: SseEvent[] = [];
  const parser = createSseParser((event) => events.push(event));
  for (const chunk of chunks) parser.push(chunk);
  return events;
}

describe('createSseParser', () => {
  it('parses named events with JSON data', () => {
    expect(parseChunks(['event: hello\ndata: {"active":true}\n\n'])).toEqual([
      { event: 'hello', data: '{"active":true}', id: null },
    ]);
  });

  it('joins multi-line data and defaults the name to message', () => {
    expect(parseChunks(['data: a\ndata: b\ndata:c\n\n'])).toEqual([
      { event: 'message', data: 'a\nb\nc', id: null },
    ]);
  });

  it('handles chunk boundaries in the middle of a line and of a frame', () => {
    const frame = 'event: channel\ndata: {"x":1}\n\nevent: ping\ndata: {}\n\n';
    for (let cut = 1; cut < frame.length; cut++) {
      const events = parseChunks([frame.slice(0, cut), frame.slice(cut)]);
      expect(events.map((e) => e.event)).toEqual(['channel', 'ping']);
      expect(events[0]?.data).toBe('{"x":1}');
    }
  });

  it('accepts \\r\\n and \\r line ends, even split across chunks', () => {
    expect(parseChunks(['event: a\r\ndata: 1\r\n\r\n']).map((e) => e.data)).toEqual(['1']);
    expect(parseChunks(['event: a\rdata: 2\r\r']).map((e) => e.data)).toEqual(['2']);
    // `\r` ends one chunk, `\n` starts the next: one line end, not two.
    expect(parseChunks(['data: 3\r', '\ndata: 4\r', '\n\r', '\n'])).toEqual([
      { event: 'message', data: '3\n4', id: null },
    ]);
  });

  it('ignores comments, unknown fields and events without data', () => {
    expect(parseChunks([': keep-alive\n\nretry: 100\nfoo: bar\n\nevent: x\n\n'])).toEqual([]);
  });

  it('keeps the last id', () => {
    expect(parseChunks(['id: 7\ndata: a\n\ndata: b\n\n']).map((e) => e.id)).toEqual(['7', '7']);
  });

  it('drops an unterminated event when the stream ends', () => {
    const events: SseEvent[] = [];
    const parser = createSseParser((event) => events.push(event));
    parser.push('event: channel\ndata: {"partial":true}\n');
    parser.end();
    parser.push('data: next\n\n');
    expect(events).toEqual([{ event: 'message', data: 'next', id: null }]);
  });
});
