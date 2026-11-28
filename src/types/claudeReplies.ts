// difit fork (claude replies): types shared by the server, the `difit mcp` bridge and the client.
import type { DiffCommentThread, DiffSelection } from './diff.js';

type ClaudeThreadState = 'sent' | 'working' | 'replied';

export interface ClaudeThreadStatus {
  threadId: string;
  state: ClaudeThreadState;
  requestId: string;
  /** The User message the event was built for (dedupe key). */
  lastMessageId: string;
  /** Hash of that message's body; a different body means "edited after sending". */
  lastMessageHash: string;
  /** ISO 8601 */
  sentAt: string;
  claimedAt: string | null;
  repliedAt: string | null;
  /** Derived on read: sent for more than 90 s without a claim. */
  stalled: boolean;
}

export type ClaudeThreadNote = 'disconnected' | 'edited' | 'send-failed';

/** What the client shows for a thread; computed from the status and the thread itself. */
export type ClaudeThreadView =
  | { kind: 'unsent'; note: ClaudeThreadNote | null }
  | { kind: 'sent'; stalled: boolean }
  | { kind: 'working' }
  | { kind: 'replied' };

export type ClaudeBridgeKind = 'mcp' | 'wait';

export interface ClaudeBridgeInfo {
  /** Random per bridge process. */
  id: string;
  kind: ClaudeBridgeKind;
  /** E.g. "~/tools/difit · 1a2b3c4d" (project dir, home-shortened, plus a session id prefix). */
  label: string;
  connectedAt: string;
  active: boolean;
  /** Always null: the spike found no signal for channel registration in `initialize`. */
  channelRegistered: boolean | null;
}

export interface ClaudeConnectionState {
  /** False on a non-loopback --host, or on the static site. */
  enabled: boolean;
  disabledReason: string | null;
  /** An active bridge client, or a `wait` client in its grace period. */
  connected: boolean;
  bridges: ClaudeBridgeInfo[];
  launchCommand: string;
}

export interface ClaudeSessionResponse {
  browserToken: string;
  connection: ClaudeConnectionState;
}

export interface ClaudeStateResponse {
  /** Bumps with every `claudeChanged`. */
  version: number;
  connection: ClaudeConnectionState;
  threads: Record<string, ClaudeThreadStatus>;
  /** Threads that fell back to unsent with a reason (cleared when sent again). */
  notes: Record<string, ClaudeThreadNote>;
}

export type ClaudeSendKind = 'batch' | 'followup';

export interface ClaudeSendRequest {
  /** The displayed diff (comment session key). */
  selection: DiffSelection;
  /** The client's current threads for that diff. */
  threads: DiffCommentThread[];
  kind: ClaudeSendKind;
  /** Follow-up: exactly one. Batch: omitted means every unsent thread. */
  threadIds?: string[];
}

export type ClaudeSendSkipReason = 'not-user' | 'in-flight' | 'unknown';

export interface ClaudeSendResponse {
  /** One per event (more than 20 threads → several). */
  requestIds: string[];
  sent: string[];
  skipped: Array<{ threadId: string; reason: ClaudeSendSkipReason }>;
}

/** Meta keys must match `[A-Za-z0-9_]+`: Claude Code drops any other key silently. */
export interface ChannelMeta {
  request_id: string;
  /** Comma-separated. */
  thread_ids: string;
  kind: ClaudeSendKind;
  port: string;
  base: string;
  target: string;
  /** Meta values are strings. */
  count: string;
}

/** SSE `channel` event on the bridge stream. */
export interface ChannelEventPayload {
  requestId: string;
  threadIds: string[];
  content: string;
  meta: ChannelMeta;
}

/** SSE `hello` event on the bridge stream. */
export interface BridgeHelloPayload {
  port: number;
  repoRoot: string;
  active: boolean;
}

// Tool I/O (bridge ⇄ server REST bodies use the same shapes)
export interface ClaimInput {
  thread_ids: string[];
}
export interface ClaimOutput {
  claimed: string[];
  unknown: string[];
}

export interface ReplyInput {
  thread_id: string;
  body: string;
  snapshot?: boolean;
}

export type SnapshotStatus =
  | 'created'
  | 'unchanged'
  | 'clean'
  | 'unavailable'
  | 'failed'
  | 'not-requested';

export interface ReplyOutput {
  message_id: string;
  snapshot: { seq: number; short_sha: string } | null;
  snapshot_status: SnapshotStatus;
}

export interface GetCommentsInput {
  status?: 'open' | 'all';
}

export interface CommentSummary {
  thread_id: string;
  file: string;
  /** "42" or "40-42" */
  lines: string;
  side: 'old' | 'new';
  state: 'unsent' | ClaudeThreadState;
  last_author: string;
  /** At most 500 characters. */
  last_message: string;
  /** "localhost:4966" */
  server: string;
}

export interface GetDiffInput {
  thread_id: string;
  /** Default 3, max 50. */
  context?: number;
}

export interface GetDiffOutput {
  file: string;
  base: string;
  target: string;
  /** Snapshot note, as in events. */
  note: string | null;
  /** Unified diff text of the thread's file, capped at 64 KB. */
  hunks: string;
  truncated: boolean;
}

export interface ClaudeHealthResponse {
  ok: true;
  pid: number;
  port: number;
  repoRoot: string;
  bridges: ClaudeBridgeInfo[];
}

export interface RegistryEntry {
  version: 1;
  port: number;
  /** `server.address().address`, e.g. "127.0.0.1" or "::1". */
  address: string;
  pid: number;
  /** Realpath of the toplevel (or the cwd in stdin mode). */
  repoRoot: string;
  /** From local history's repo context. */
  worktreeId: string | null;
  /** 32 random bytes, hex. */
  bridgeToken: string;
  startedAt: string;
  difitVersion: string;
}

export const CLAUDE_LAUNCH_COMMAND = 'claude --dangerously-load-development-channels server:difit';

/** Bridge stream request headers. */
export const BRIDGE_HEADERS = {
  id: 'x-difit-bridge-id',
  kind: 'x-difit-bridge-kind',
  label: 'x-difit-bridge-label',
} as const;

export const BROWSER_TOKEN_HEADER = 'x-difit-token';
