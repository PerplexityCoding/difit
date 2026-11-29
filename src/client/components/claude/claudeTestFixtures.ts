// Test-only fixtures for the claude replies web UI.
import type {
  ClaudeConnectionState,
  ClaudeStateResponse,
  ClaudeThreadStatus,
} from '../../../types/claudeReplies.js';
import type { DiffCommentThread } from '../../../types/diff.js';

export const LAUNCH = 'claude --dangerously-load-development-channels server:difit';

/** `[messageId, author, body]` per message. */
export function makeThread(
  id: string,
  messages: Array<[string, string, string]>,
): DiffCommentThread {
  return {
    id,
    filePath: 'src/a.ts',
    createdAt: '2026-11-29T10:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
    position: { side: 'new', line: 3 },
    messages: messages.map(([messageId, author, body]) => ({
      id: messageId,
      author,
      body,
      createdAt: '2026-11-29T10:00:00.000Z',
      updatedAt: '2026-11-29T10:00:00.000Z',
    })),
  };
}

export function makeConnection(connected: boolean): ClaudeConnectionState {
  return {
    enabled: true,
    disabledReason: null,
    connected,
    bridges: connected
      ? [
          {
            id: 'b1',
            kind: 'mcp',
            label: '~/proj · 1a2b3c4d',
            connectedAt: '2026-11-29T10:00:00.000Z',
            active: true,
            channelRegistered: null,
          },
        ]
      : [],
    launchCommand: LAUNCH,
  };
}

export function makeStatus(
  threadId: string,
  lastMessageId: string,
  lastMessageHash: string,
  state: ClaudeThreadStatus['state'] = 'sent',
  sentAt = new Date().toISOString(),
): ClaudeThreadStatus {
  return {
    threadId,
    state,
    requestId: 'r1-1',
    lastMessageId,
    lastMessageHash,
    sentAt,
    claimedAt: null,
    repliedAt: null,
    stalled: false,
  };
}

export function makeState(
  version: number,
  connected: boolean,
  threads: ClaudeStateResponse['threads'] = {},
  notes: ClaudeStateResponse['notes'] = {},
): ClaudeStateResponse {
  return { version, connection: makeConnection(connected), threads, notes };
}
