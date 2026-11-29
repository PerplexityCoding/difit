/**
 * difit fork (claude replies): a minimal Server-Sent Events parser for the
 * bridge stream. Node has no global `EventSource`, so `server-link.ts` feeds
 * the decoded `fetch` body into this. Pure.
 *
 * Follows the WHATWG rules that matter here: `\n`, `\r\n` and `\r` line ends,
 * multi-line `data`, `:` comments, one optional space after the colon, and a
 * blank line that dispatches the event. Events without data are dropped.
 */

export interface SseEvent {
  event: string;
  data: string;
  id: string | null;
}

export interface SseParser {
  /** Feeds a decoded chunk; chunk boundaries may fall anywhere, even inside `\r\n`. */
  push(chunk: string): void;
  /** The stream ended: an unterminated event is discarded (as EventSource does). */
  end(): void;
}

export function createSseParser(onEvent: (event: SseEvent) => void): SseParser {
  let buffer = '';
  /** The previous chunk ended with `\r`: a leading `\n` in the next one belongs to it. */
  let pendingCr = false;
  let eventName = '';
  let dataLines: string[] = [];
  let lastId: string | null = null;

  const dispatch = () => {
    if (dataLines.length > 0) {
      onEvent({ event: eventName || 'message', data: dataLines.join('\n'), id: lastId });
    }
    eventName = '';
    dataLines = [];
  };

  const processLine = (line: string) => {
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        eventName = value;
        break;
      case 'data':
        dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) lastId = value;
        break;
      default:
        // `retry` and unknown fields are ignored.
        break;
    }
  };

  return {
    push(chunk) {
      let text = chunk;
      if (pendingCr && text.startsWith('\n')) text = text.slice(1);
      pendingCr = false;
      buffer += text;
      let start = 0;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        if (ch !== '\n' && ch !== '\r') continue;
        processLine(buffer.slice(start, i));
        if (ch === '\r') {
          if (i + 1 === buffer.length) pendingCr = true;
          else if (buffer[i + 1] === '\n') i++;
        }
        start = i + 1;
      }
      buffer = buffer.slice(start);
    },
    end() {
      buffer = '';
      pendingCr = false;
      eventName = '';
      dataLines = [];
    },
  };
}
