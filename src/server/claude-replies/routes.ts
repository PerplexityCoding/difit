/**
 * difit fork (claude replies): the `/api/claude/*` routes (design §6).
 *
 * Browser (X-Difit-Token): GET session · GET state · POST send
 * Bridge (Bearer token from the registry file): GET health · GET bridge/stream ·
 *   POST ack · POST claim · POST threads/:id/replies · GET threads · GET threads/:id/diff
 *
 * Only `POST /api/claude/send` creates channel events (R8.1).
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';

import express, { type Express, type RequestHandler } from 'express';

import pkg from '../../../package.json' with { type: 'json' };
import {
  BRIDGE_HEADERS,
  CLAUDE_LAUNCH_COMMAND,
  type ChannelEventPayload,
  type ClaimInput,
  type ClaimOutput,
  type ClaudeBridgeKind,
  type ClaudeConnectionState,
  type ClaudeHealthResponse,
  type ClaudeSendKind,
  type ClaudeSendRequest,
  type ClaudeSendResponse,
  type ClaudeSessionResponse,
  type ClaudeStateResponse,
  type CommentSummary,
  type GetCommentsInput,
  type GetDiffInput,
  type GetDiffOutput,
  type ReplyInput,
  type ReplyOutput,
  type SnapshotStatus,
} from '../../types/claudeReplies.js';
import type {
  DiffCommentMessage,
  DiffCommentThread,
  DiffResponse,
  DiffSelection,
} from '../../types/diff.js';
import { EMPTY_TREE_SHA } from '../../types/localHistory.js';
import type { WatchEvent } from '../../types/watch.js';
import { appendReplyFooter, type ReplyFooter } from '../../utils/claudeReplyFooter.js';
import {
  CLAUDE_AUTHOR,
  hasClaudeMessage,
  isClaudeAuthor,
  isUnsent,
  lastUserMessage,
  newUserMessageIds,
} from '../../utils/claudeThreadRules.js';
import { createId } from '../../utils/createId.js';
import { createDiffSelection } from '../../utils/diffSelection.js';
import { resolveRepoContext } from '../local-history/repo-context.js';
import type { LocalHistory } from '../local-history/routes.js';

import { createBridgeHub, type BridgeHub } from './bridge-hub.js';
import { buildDiffExcerpt, findDiffFile, formatFileHunks, lineRange } from './diff-text.js';
import { formatChannelEvent, splitIntoEvents } from './event-format.js';
import {
  removeDeadEntries,
  removeRegistryEntry,
  removeRegistryEntrySync,
  writeRegistryEntry,
} from './registry.js';
import { createClaudeSecurity, isLoopbackBind } from './security.js';
import {
  applyAckTimeout,
  applyBridgeGone,
  applyClaim,
  applyReply,
  applySend,
  EMPTY_THREAD_STATUS,
  selectSendable,
  snapshotState,
  type ThreadStatusState,
} from './thread-status.js';

const MAX_REPLY_LENGTH = 16_000;
const MAX_CLAIM_IDS = 50;
const MAX_SEND_THREADS = 500;
const SUMMARY_MESSAGE_LENGTH = 500;
const MAX_DIFF_CONTEXT = 50;

/** The comment sessions of `server.ts`, seen through the few operations this feature needs. */
export interface ClaudeCommentsAccessor {
  findThread(threadId: string): { selection: DiffSelection; thread: DiffCommentThread } | null;
  listThreads(): Array<{ selection: DiffSelection; thread: DiffCommentThread }>;
  /** Appends through `updateCommentSession`; false when the thread is gone. */
  appendMessage(threadId: string, message: DiffCommentMessage): boolean;
  /** Merges the client's threads into the session and returns the merged list. */
  mergeThreads(selection: DiffSelection, threads: DiffCommentThread[]): DiffCommentThread[];
  getDiff(selection: DiffSelection, contextLines?: number): Promise<DiffResponse>;
}

export interface ClaudeRepliesDeps {
  app: Express;
  comments: ClaudeCommentsAccessor;
  localHistory: Pick<LocalHistory, 'promptContext' | 'takeSnapshot'>;
  broadcast: (event: WatchEvent) => void;
  repositoryPath: string;
  stdinMode: boolean;
  /** `pnpm dev`: the page is served by Vite on another loopback port. */
  devMode?: boolean;
  now?: () => number;
  onWarning?: (message: string) => void;
  /** Tests: don't touch the real registry or process handlers. */
  registry?: boolean;
  /** Tests: fixed tokens instead of random ones. */
  tokens?: { browser: string; bridge: string };
}

export interface ClaudeReplies {
  start(listen: { port: number; address: string; host: string | undefined }): Promise<void>;
  stop(): Promise<void>;
}

/** An untrusted JSON body: every field may be missing or of the wrong type. */
type Untrusted<T> = { [K in keyof T]?: unknown };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function parseSelection(value: unknown): DiffSelection | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!isString(v.baseCommitish) || !isString(v.targetCommitish)) return null;
  if (v.baseCommitish.includes(':') || v.targetCommitish.includes(':')) return null;
  return createDiffSelection(
    v.baseCommitish,
    v.targetCommitish,
    v.baseMode === 'merge-base' ? 'merge-base' : undefined,
  );
}

function isThread(value: unknown): value is DiffCommentThread {
  if (typeof value !== 'object' || value === null) return false;
  const t = value as Record<string, unknown>;
  const position = t.position as Record<string, unknown> | undefined;
  return (
    isString(t.id) &&
    isString(t.filePath) &&
    typeof position === 'object' &&
    position !== null &&
    (position.side === 'old' || position.side === 'new') &&
    Array.isArray(t.messages) &&
    t.messages.every(
      (m: unknown) =>
        typeof m === 'object' &&
        m !== null &&
        isString((m as Record<string, unknown>).id) &&
        isString((m as Record<string, unknown>).body),
    )
  );
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

function sanitizeLabelHeader(value: string | undefined): string {
  return (value ?? '')
    .replace(/[^\p{L}\p{N} ~/._@:·-]/gu, '')
    .trim()
    .slice(0, 80);
}

function lineText(line: number | { start: number; end: number }): string {
  const { start, end } = lineRange(line);
  return start === end ? `${start}` : `${start}-${end}`;
}

export function registerClaudeReplies(deps: ClaudeRepliesDeps): ClaudeReplies {
  const { app, comments, localHistory, stdinMode } = deps;
  const now = deps.now ?? Date.now;
  const onWarning = deps.onWarning ?? ((message: string) => console.warn(message));
  const useRegistry = deps.registry ?? true;

  const browserToken = deps.tokens?.browser ?? randomBytes(32).toString('hex');
  const bridgeToken = deps.tokens?.bridge ?? randomBytes(32).toString('hex');

  let started = false;
  let enabled = true;
  let disabledReason: string | null = null;
  let port = 0;
  let repoRoot = deps.repositoryPath;
  let registered: { port: number; pid: number } | null = null;
  const exitHandlers: Array<{ event: 'exit' | 'SIGTERM'; handler: () => void }> = [];

  let status: ThreadStatusState = EMPTY_THREAD_STATUS;
  let version = 0;

  const broadcastChange = () => {
    version += 1;
    deps.broadcast({ type: 'claudeChanged', version, timestamp: new Date(now()).toISOString() });
  };

  const setStatus = (next: ThreadStatusState) => {
    if (next === status) return;
    status = next;
    broadcastChange();
  };

  const hub: BridgeHub = createBridgeHub({
    onChange: broadcastChange,
    onAllGone: () => setStatus(applyBridgeGone(status)),
    onAckTimeout: (requestId) => setStatus(applyAckTimeout(status, requestId)),
    now,
  });

  const connection = (): ClaudeConnectionState => ({
    enabled,
    disabledReason,
    connected: enabled && hub.connected(),
    bridges: enabled ? hub.bridges() : [],
    launchCommand: CLAUDE_LAUNCH_COMMAND,
  });

  const security = createClaudeSecurity({
    policy: { port: () => port, anyLoopbackPort: deps.devMode === true },
    browserToken,
    bridgeToken,
  });

  const gate: RequestHandler = (req, res, next) => {
    if (!started) {
      res.status(503).json({ error: 'difit is starting' });
      return;
    }
    if (!enabled && req.path !== '/session') {
      res.status(404).json({ error: disabledReason ?? 'Claude replies are disabled' });
      return;
    }
    next();
  };

  const router = express.Router();
  router.use(gate, security.hostCheck, security.noCors);

  // -------------------------------------------------------------------------
  // Browser routes

  router.get('/session', (_req, res) => {
    const body: ClaudeSessionResponse = {
      browserToken: enabled ? browserToken : '',
      connection: connection(),
    };
    res.set('Cache-Control', 'no-store').json(body);
  });

  router.get('/state', security.browserAuth, (_req, res) => {
    const body: ClaudeStateResponse = {
      ...snapshotState(status, now()),
      version,
      connection: connection(),
    };
    res.set('Cache-Control', 'no-store').json(body);
  });

  router.post('/send', security.browserAuth, async (req, res) => {
    const body = (req.body ?? {}) as Untrusted<ClaudeSendRequest>;
    const selection = parseSelection(body.selection);
    const kind: ClaudeSendKind | null =
      body.kind === 'batch' || body.kind === 'followup' ? body.kind : null;
    const threadIds = Array.isArray(body.threadIds) ? body.threadIds.filter(isString) : undefined;
    if (!selection || !kind || !Array.isArray(body.threads)) {
      res.status(400).json({ error: 'selection, kind and threads are required' });
      return;
    }
    if (body.threads.length > MAX_SEND_THREADS || !body.threads.every(isThread)) {
      res.status(400).json({ error: 'threads must be a list of comment threads' });
      return;
    }
    if (kind === 'followup' && threadIds?.length !== 1) {
      res.status(400).json({ error: 'a follow-up names exactly one thread' });
      return;
    }
    if (!hub.connected()) {
      res.status(409).json({ error: 'Claude is not connected' });
      return;
    }

    try {
      const merged = comments.mergeThreads(selection, body.threads);
      const byId = new Map(merged.map((thread) => [thread.id, thread]));
      const skipped: ClaudeSendResponse['skipped'] = [];
      let candidates = merged;
      if (threadIds) {
        candidates = [];
        for (const id of threadIds) {
          const thread = byId.get(id);
          if (thread) candidates.push(thread);
          else skipped.push({ threadId: id, reason: 'unknown' });
        }
      }
      if (kind === 'followup' && candidates[0] && !hasClaudeMessage(candidates[0])) {
        res.status(400).json({ error: 'a follow-up needs a thread Claude already answered' });
        return;
      }

      const selected = selectSendable(status, candidates);
      skipped.push(...selected.skipped);
      if (kind === 'batch') {
        // Only threads the user is waiting on count as skipped; answered ones are just not sent.
        for (let i = skipped.length - 1; i >= 0; i--) {
          if (skipped[i]?.reason === 'not-user' && !threadIds) skipped.splice(i, 1);
        }
      }
      if (selected.sendable.length === 0) {
        res.json({ requestIds: [], sent: [], skipped } satisfies ClaudeSendResponse);
        return;
      }

      // Answer to open question 5: the user's own edits made before the send stay their own point.
      if (!stdinMode) {
        const count = selected.sendable.length;
        await localHistory
          .takeSnapshot({
            trigger: 'prompt',
            label: `💬 review: ${count} comment${count === 1 ? '' : 's'}`,
            onlyIfEnabled: true,
          })
          .catch((error: unknown) =>
            onWarning(`difit: prompt snapshot before send failed (${errorMessage(error)})`),
          );
      }

      let diff: DiffResponse | null = null;
      try {
        diff = await comments.getDiff(selection);
      } catch {
        diff = null; // Events go out without the <diff> excerpt.
      }
      const snapshotNote = localHistory.promptContext(selection)?.note ?? null;
      const requestBase = `r${now().toString(36)}${randomBytes(2).toString('hex')}`;
      const groups = splitIntoEvents(selected.sendable);
      const requestIds: string[] = [];
      const sent: string[] = [];

      for (const [index, group] of groups.entries()) {
        const requestId = `${requestBase}-${index + 1}`;
        const newMessageIds = new Set(group.flatMap((c) => [...newUserMessageIds(c.thread)]));
        const { content, meta } = formatChannelEvent({
          requestId,
          kind,
          port,
          selection,
          snapshotNote,
          threads: group.map((c) => ({
            thread: c.thread,
            diffExcerpt: buildDiffExcerpt(diff, c.thread),
          })),
          newMessageIds,
          part: { index: index + 1, total: groups.length },
        });
        const payload: ChannelEventPayload = {
          requestId,
          threadIds: group.map((c) => c.thread.id),
          content,
          meta,
        };
        if (hub.dispatch(payload) === null) break;
        status = applySend(status, requestId, group, now());
        requestIds.push(requestId);
        sent.push(...payload.threadIds);
      }

      if (requestIds.length === 0) {
        res.status(409).json({ error: 'Claude is not connected' });
        return;
      }
      broadcastChange();
      res.json({ requestIds, sent, skipped } satisfies ClaudeSendResponse);
    } catch (error) {
      console.error('Error sending comments to Claude:', error);
      res.status(500).json({ error: `send failed: ${errorMessage(error)}` });
    }
  });

  // -------------------------------------------------------------------------
  // Bridge routes

  router.get('/health', security.bridgeAuth, (_req, res) => {
    const body: ClaudeHealthResponse = {
      ok: true,
      pid: process.pid,
      port,
      repoRoot,
      bridges: hub.bridges(),
    };
    res.json(body);
  });

  router.get('/bridge/stream', security.bridgeAuth, (req, res) => {
    const id = req.get(BRIDGE_HEADERS.id) ?? '';
    const kindHeader = req.get(BRIDGE_HEADERS.kind);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id) || (kindHeader !== 'mcp' && kindHeader !== 'wait')) {
      res.status(400).json({ error: 'bridge id and kind headers are required' });
      return;
    }
    const kind: ClaudeBridgeKind = kindHeader;
    const label = sanitizeLabelHeader(req.get(BRIDGE_HEADERS.label)) || id.slice(0, 8);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders();
    const remove = hub.add(res, { id, kind, label }, { port, repoRoot });
    req.on('close', remove);
  });

  router.post('/ack', security.bridgeAuth, (req, res) => {
    const requestId = (req.body as { request_id?: unknown } | undefined)?.request_id;
    if (!isString(requestId)) {
      res.status(400).json({ error: 'request_id is required' });
      return;
    }
    res.json({ ok: hub.ack(requestId) });
  });

  router.post('/claim', security.bridgeAuth, (req, res) => {
    const ids = ((req.body ?? {}) as Untrusted<ClaimInput>).thread_ids;
    if (
      !Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_CLAIM_IDS ||
      !ids.every(isString)
    ) {
      res.status(400).json({ error: `thread_ids must hold 1 to ${MAX_CLAIM_IDS} ids` });
      return;
    }
    const result = applyClaim(status, ids, now());
    setStatus(result.state);
    res.json({ claimed: result.claimed, unknown: result.unknown } satisfies ClaimOutput);
  });

  const replyFooter = async (
    thread: DiffCommentThread,
  ): Promise<{
    status: SnapshotStatus;
    footer: ReplyFooter | null;
    snapshot: ReplyOutput['snapshot'];
  }> => {
    if (stdinMode) return { status: 'unavailable', footer: null, snapshot: null };
    try {
      const label = `💬 ${firstLine(lastUserMessage(thread)?.body ?? thread.messages.at(-1)?.body ?? '')}`;
      const outcome = await localHistory.takeSnapshot({ trigger: 'reply', label });
      if (!outcome) return { status: 'unavailable', footer: null, snapshot: null };
      const { result, latest, previous, headSha } = outcome;
      if (result.status === 'created') {
        const snap = result.snapshot;
        const from = previous
          ? { seq: previous.seq, sha: previous.shortSha }
          : { seq: null, sha: shortSha(headSha ?? EMPTY_TREE_SHA) };
        return {
          status: 'created',
          footer: { kind: 'snapshot', seq: snap.seq, sha: snap.shortSha, from },
          snapshot: { seq: snap.seq, short_sha: snap.shortSha },
        };
      }
      if (result.reason === 'unchanged') {
        return {
          status: 'unchanged',
          footer: { kind: 'unchanged', sinceSeq: latest?.seq ?? null },
          snapshot: null,
        };
      }
      if (result.reason === 'clean') {
        return { status: 'clean', footer: { kind: 'unchanged', sinceSeq: null }, snapshot: null };
      }
      onWarning(
        `difit: reply snapshot skipped (${result.reason}${result.detail ? `: ${result.detail}` : ''})`,
      );
      return { status: 'failed', footer: null, snapshot: null };
    } catch (error) {
      onWarning(`difit: reply snapshot failed (${errorMessage(error)})`);
      return { status: 'failed', footer: null, snapshot: null };
    }
  };

  router.post('/threads/:id/replies', security.bridgeAuth, async (req, res) => {
    const threadId = req.params.id;
    const body = (req.body ?? {}) as Untrusted<Omit<ReplyInput, 'thread_id'>>;
    if (!isString(body.body) || body.body.trim() === '' || body.body.length > MAX_REPLY_LENGTH) {
      res.status(400).json({ error: `body must be 1 to ${MAX_REPLY_LENGTH} characters` });
      return;
    }
    if (body.snapshot !== undefined && typeof body.snapshot !== 'boolean') {
      res.status(400).json({ error: 'snapshot must be a boolean' });
      return;
    }
    const found = comments.findThread(threadId);
    if (!found) {
      res
        .status(404)
        .json({ error: `thread ${threadId} was not found (it may have been resolved)` });
      return;
    }

    const snapshot =
      body.snapshot === true
        ? await replyFooter(found.thread)
        : { status: 'not-requested' as const, footer: null, snapshot: null };
    const timestamp = new Date(now()).toISOString();
    const message: DiffCommentMessage = {
      id: createId(),
      author: CLAUDE_AUTHOR,
      body: appendReplyFooter(body.body.trim(), snapshot.footer),
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    if (!comments.appendMessage(threadId, message)) {
      res.status(404).json({ error: `thread ${threadId} was resolved` });
      return;
    }
    setStatus(applyReply(status, found.thread, now()));
    const output: ReplyOutput = {
      message_id: message.id,
      snapshot: snapshot.snapshot,
      snapshot_status: snapshot.status,
    };
    res.status(201).json(output);
  });

  router.get('/threads', security.bridgeAuth, (req, res) => {
    const filter: GetCommentsInput['status'] = req.query.status === 'all' ? 'all' : 'open';
    const seen = new Set<string>();
    const threads: CommentSummary[] = [];
    for (const { thread } of comments.listThreads()) {
      if (seen.has(thread.id)) continue;
      seen.add(thread.id);
      const last = thread.messages.at(-1);
      if (filter === 'open' && (!last || isClaudeAuthor(last.author))) continue;
      const stored = status.statuses[thread.id];
      threads.push({
        thread_id: thread.id,
        file: thread.filePath,
        lines: lineText(thread.position.line),
        side: thread.position.side,
        state: isUnsent(thread, stored) || !stored ? 'unsent' : stored.state,
        last_author: last?.author ?? '',
        last_message: (last?.body ?? '').slice(0, SUMMARY_MESSAGE_LENGTH),
        server: `localhost:${port}`,
      });
    }
    res.json({ threads });
  });

  router.get('/threads/:id/diff', security.bridgeAuth, async (req, res) => {
    const found = comments.findThread(req.params.id);
    if (!found) {
      res.status(404).json({ error: `thread ${req.params.id} was not found` });
      return;
    }
    const raw = Number(req.query.context ?? 3);
    const context: NonNullable<GetDiffInput['context']> = Number.isInteger(raw)
      ? Math.max(0, Math.min(MAX_DIFF_CONTEXT, raw))
      : 3;
    try {
      const diff = await comments.getDiff(found.selection, context);
      const file = findDiffFile(diff, found.thread.filePath);
      const hunks = file ? formatFileHunks(file) : { text: '', truncated: false };
      const body: GetDiffOutput = {
        file: found.thread.filePath,
        base: found.selection.baseCommitish,
        target: found.selection.targetCommitish,
        note: file
          ? (localHistory.promptContext(found.selection)?.note ?? null)
          : 'the file is not part of this diff any more',
        hunks: hunks.text,
        truncated: hunks.truncated,
      };
      res.json(body);
    } catch (error) {
      res.status(500).json({ error: `diff failed: ${errorMessage(error)}` });
    }
  });

  app.use('/api/claude', router);

  // -------------------------------------------------------------------------
  // Lifecycle

  const unregister = () => {
    for (const { event, handler } of exitHandlers) process.off(event, handler);
    exitHandlers.length = 0;
  };

  return {
    async start(listen) {
      port = listen.port;
      if (!isLoopbackBind(listen.host)) {
        enabled = false;
        disabledReason = `Claude replies are off because difit is bound to ${listen.host ?? ''}, not to localhost`;
        onWarning(`⚠️  ${disabledReason}.`);
        started = true;
        return;
      }
      started = true;

      const ctx = stdinMode
        ? null
        : await resolveRepoContext(deps.repositoryPath).catch(() => null);
      repoRoot =
        ctx?.toplevel ?? (await fs.realpath(deps.repositoryPath).catch(() => deps.repositoryPath));
      if (!useRegistry) return;

      try {
        await removeDeadEntries();
        const pid = process.pid;
        await writeRegistryEntry({
          version: 1,
          port,
          address: listen.address,
          pid,
          repoRoot,
          worktreeId: ctx?.worktreeId ?? null,
          bridgeToken,
          startedAt: new Date(now()).toISOString(),
          difitVersion: pkg.version,
        });
        registered = { port, pid };
        const onExit = () => removeRegistryEntrySync(port, pid);
        process.on('exit', onExit);
        exitHandlers.push({ event: 'exit', handler: onExit });
        if (process.listenerCount('SIGTERM') === 0) {
          // Without a handler, SIGTERM ends the process without running 'exit' listeners.
          const onTerm = () => {
            onExit();
            process.exit(143);
          };
          process.once('SIGTERM', onTerm);
          exitHandlers.push({ event: 'SIGTERM', handler: onTerm });
        }
      } catch (error) {
        onWarning(
          `difit: Claude can't discover this server (registry write failed: ${errorMessage(error)})`,
        );
      }
    },

    async stop() {
      hub.close();
      unregister();
      if (registered) {
        await removeRegistryEntry(registered.port, registered.pid).catch(() => false);
        registered = null;
      }
    },
  };
}
