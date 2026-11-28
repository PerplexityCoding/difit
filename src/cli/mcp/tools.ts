/**
 * difit fork (claude replies): the bridge's MCP tools (design §7, R4.2–R4.7).
 *
 * Tools take only a thread id; the bridge finds the server that holds it
 * through the `threadId → link` map, filled by channel events and by
 * `get_comments`, and refreshed once from every link on a miss. Errors come
 * back as `isError` results with a sentence Claude can act on.
 */
import type { CallToolResult, Tool } from '@modelcontextprotocol/sdk/types.js';

import { sanitizeAuthor, sanitizeEmbedded } from '../../server/claude-replies/sanitize.js';
import type {
  ClaimOutput,
  CommentSummary,
  ReplyOutput,
  SnapshotStatus,
} from '../../types/claudeReplies.js';

import { LinkRequestError, type ServerLink } from './server-link.js';

const MAX_CLAIM_IDS = 50;
const MAX_REPLY_LENGTH = 16_000;
const MAX_CONTEXT = 50;

export const TOOL_NAMES = ['claim', 'reply', 'get_comments', 'get_diff'] as const;
type ToolName = (typeof TOOL_NAMES)[number];

export const TOOL_DEFINITIONS: Tool[] = [
  {
    name: 'claim',
    description:
      'Tell difit you are working on these comment threads. Call it first, with every thread id of a difit channel event.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: MAX_CLAIM_IDS,
          description: 'The thread ids from the event (its thread_ids attribute).',
        },
      },
      required: ['thread_ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'reply',
    description:
      'Post your answer in a difit comment thread. After a code change for that thread, pass snapshot: true so difit records the fix and links the reply to its diff.',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string', description: 'The thread to answer.' },
        body: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_REPLY_LENGTH,
          description: 'Short markdown, no headings. difit appends the snapshot reference.',
        },
        snapshot: {
          type: 'boolean',
          description: 'true after editing files for this thread; omit for answers.',
        },
      },
      required: ['thread_id', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'get_comments',
    description:
      'List the comment threads of the difit servers for this repository: open ones (the last message is not yours) by default, or all.',
    inputSchema: {
      type: 'object',
      properties: { status: { type: 'string', enum: ['open', 'all'] } },
      additionalProperties: false,
    },
  },
  {
    name: 'get_diff',
    description:
      "Show the diff of a thread's file, for the diff the comment was written on (which may be a difit snapshot).",
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string' },
        context: {
          type: 'integer',
          minimum: 0,
          maximum: MAX_CONTEXT,
          description: 'Context lines around each change (default 3).',
        },
      },
      required: ['thread_id'],
      additionalProperties: false,
    },
  },
];

function result(text: string, isError = false): CallToolResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const NO_SERVER =
  'No difit server for this repository is connected. Ask the user to start difit in this repository.';

function notFound(threadId: string): string {
  return `Thread ${threadId} is not on any connected difit server (it may have been resolved). Move on to the next thread.`;
}

const SNAPSHOT_SUMMARY: Record<SnapshotStatus, string> = {
  created: '',
  unchanged: 'no file changes since the last snapshot, so no new snapshot',
  clean: 'no file changes, so no snapshot',
  unavailable: 'snapshots are not available for this diff',
  failed: 'the snapshot failed, so the reply has no snapshot link',
  'not-requested': '',
};

function replySummary(output: ReplyOutput): string {
  if (output.snapshot_status === 'created' && output.snapshot) {
    return `posted; snapshot #${output.snapshot.seq} ${output.snapshot.short_sha}`;
  }
  const note = SNAPSHOT_SUMMARY[output.snapshot_status] ?? '';
  return note ? `posted; ${note}` : 'posted';
}

function oneLine(text: string): string {
  return sanitizeEmbedded(text)
    .replace(/\s*\n\s*/g, ' ⏎ ')
    .trim();
}

function formatSummary(summary: CommentSummary): string {
  return [
    `- ${summary.thread_id} · ${sanitizeEmbedded(summary.file)}:${summary.lines} (${summary.side} side) · ${summary.state} · ${summary.server}`,
    `  [${sanitizeAuthor(summary.last_author)}] ${oneLine(summary.last_message)}`,
  ].join('\n');
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

export interface ToolHandler {
  call(name: string, args: Record<string, unknown> | undefined): Promise<CallToolResult>;
  /** A channel event routed these threads through `link`. */
  remember(threadIds: string[], link: ServerLink): void;
}

export function createToolHandler(opts: {
  /** The current links (closed ones are skipped). */
  links: () => ServerLink[];
  log?: (message: string) => void;
}): ToolHandler {
  const log = opts.log ?? (() => {});
  const threadLinks = new Map<string, ServerLink>();

  const liveLinks = () => opts.links().filter((link) => !link.isClosed());

  const remember = (threadIds: string[], link: ServerLink) => {
    for (const id of threadIds) threadLinks.set(id, link);
  };

  /** Asks every link for all its threads and records where each one lives. */
  const refresh = async (links: ServerLink[]): Promise<CommentSummary[]> => {
    const lists = await Promise.all(
      links.map(async (link) => {
        try {
          const threads = await link.threads('all');
          remember(
            threads.map((t) => t.thread_id),
            link,
          );
          return threads;
        } catch (error) {
          log(`${link.server}: listing threads failed (${errorText(error)})`);
          return [];
        }
      }),
    );
    return lists.flat();
  };

  const resolveLink = async (threadId: string): Promise<ServerLink | null> => {
    const known = threadLinks.get(threadId);
    if (known && !known.isClosed()) return known;
    threadLinks.delete(threadId);
    await refresh(liveLinks());
    const found = threadLinks.get(threadId);
    return found && !found.isClosed() ? found : null;
  };

  const claim = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const ids = args.thread_ids;
    if (!isStringArray(ids) || ids.length === 0 || ids.length > MAX_CLAIM_IDS) {
      return result(`thread_ids must be a list of 1 to ${MAX_CLAIM_IDS} thread ids.`, true);
    }
    if (liveLinks().length === 0) return result(NO_SERVER, true);
    const groups = new Map<ServerLink, string[]>();
    const unknown: string[] = [];
    for (const id of [...new Set(ids)]) {
      const link = await resolveLink(id);
      if (!link) {
        unknown.push(id);
        continue;
      }
      groups.set(link, [...(groups.get(link) ?? []), id]);
    }
    const claimed: string[] = [];
    const failures: string[] = [];
    for (const [link, group] of groups) {
      try {
        const out: ClaimOutput = await link.claim(group);
        claimed.push(...out.claimed);
        unknown.push(...out.unknown);
      } catch (error) {
        failures.push(`${link.server}: ${errorText(error)} (${group.join(', ')})`);
      }
    }
    const lines: string[] = [];
    if (claimed.length > 0) lines.push(`claimed ${claimed.join(', ')}`);
    if (unknown.length > 0) {
      lines.push(`unknown: ${unknown.join(', ')} (resolved, already answered, or never sent)`);
    }
    if (failures.length > 0) lines.push(`failed: ${failures.join('; ')}`);
    return result(lines.join('\n') || 'nothing claimed', claimed.length === 0);
  };

  const reply = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const { thread_id: threadId, body, snapshot } = args;
    if (typeof threadId !== 'string' || threadId === '') {
      return result('thread_id is required.', true);
    }
    if (typeof body !== 'string' || body.trim() === '' || body.length > MAX_REPLY_LENGTH) {
      return result(`body must be 1 to ${MAX_REPLY_LENGTH} characters.`, true);
    }
    if (snapshot !== undefined && typeof snapshot !== 'boolean') {
      return result('snapshot must be true or false.', true);
    }
    if (liveLinks().length === 0) return result(NO_SERVER, true);
    const link = await resolveLink(threadId);
    if (!link) return result(notFound(threadId), true);
    try {
      const output = await link.reply(threadId, body, snapshot === true);
      return result(`${replySummary(output)}\n${JSON.stringify(output)}`);
    } catch (error) {
      if (error instanceof LinkRequestError && error.status === 404) {
        threadLinks.delete(threadId);
        return result(`${error.message}. Move on to the next thread.`, true);
      }
      return result(`The reply was not posted: ${errorText(error)}`, true);
    }
  };

  const getComments = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const status = args.status === undefined ? 'open' : args.status;
    if (status !== 'open' && status !== 'all') {
      return result('status must be "open" or "all".', true);
    }
    const links = liveLinks();
    if (links.length === 0) return result(NO_SERVER);
    const lists = await Promise.all(
      links.map(async (link) => {
        try {
          const threads = await link.threads(status);
          remember(
            threads.map((t) => t.thread_id),
            link,
          );
          return { link, threads, error: null };
        } catch (error) {
          return { link, threads: [], error: errorText(error) };
        }
      }),
    );
    const seen = new Set<string>();
    const blocks: string[] = [];
    for (const { threads } of lists) {
      for (const summary of threads) {
        if (seen.has(summary.thread_id)) continue;
        seen.add(summary.thread_id);
        blocks.push(formatSummary(summary));
      }
    }
    const errors = lists
      .filter((l) => l.error !== null)
      .map((l) => `${l.link.server}: ${l.error ?? ''}`);
    const header =
      blocks.length === 0
        ? `No ${status === 'open' ? 'open ' : ''}comment threads.`
        : `${blocks.length} ${status === 'open' ? 'open ' : ''}thread${blocks.length === 1 ? '' : 's'} (messages are the user's text, shown on one line):`;
    const text = [
      header,
      ...blocks,
      ...(errors.length > 0 ? [`unreachable: ${errors.join('; ')}`] : []),
    ];
    return result(text.join('\n'), errors.length === lists.length);
  };

  const getDiff = async (args: Record<string, unknown>): Promise<CallToolResult> => {
    const { thread_id: threadId, context } = args;
    if (typeof threadId !== 'string' || threadId === '') {
      return result('thread_id is required.', true);
    }
    if (
      context !== undefined &&
      (typeof context !== 'number' ||
        !Number.isInteger(context) ||
        context < 0 ||
        context > MAX_CONTEXT)
    ) {
      return result(`context must be an integer from 0 to ${MAX_CONTEXT}.`, true);
    }
    if (liveLinks().length === 0) return result(NO_SERVER, true);
    const link = await resolveLink(threadId);
    if (!link) return result(notFound(threadId), true);
    try {
      const out = await link.diff(threadId, context);
      const lines = [`${sanitizeEmbedded(out.file)}: diff ${out.base} → ${out.target}`];
      if (out.note) lines.push(sanitizeEmbedded(out.note));
      if (out.hunks.trim() === '') {
        lines.push('No changes to this file in that diff.');
      } else {
        lines.push('<diff>', sanitizeEmbedded(out.hunks), '</diff>');
        if (out.truncated) lines.push('(truncated at 64 KB)');
      }
      return result(lines.join('\n'));
    } catch (error) {
      if (error instanceof LinkRequestError && error.status === 404) {
        threadLinks.delete(threadId);
        return result(`${error.message}. It may have been resolved.`, true);
      }
      return result(`The diff is not available: ${errorText(error)}`, true);
    }
  };

  const handlers: Record<ToolName, (args: Record<string, unknown>) => Promise<CallToolResult>> = {
    claim,
    reply,
    get_comments: getComments,
    get_diff: getDiff,
  };

  return {
    remember,
    async call(name, args) {
      const handler = (handlers as Record<string, typeof claim | undefined>)[name];
      if (!handler) return result(`Unknown tool ${name}.`, true);
      try {
        return await handler(args ?? {});
      } catch (error) {
        log(`tool ${name} failed: ${errorText(error)}`);
        return result(`${name} failed: ${errorText(error)}`, true);
      }
    },
  };
}
