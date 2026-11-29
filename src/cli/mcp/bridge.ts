/**
 * difit fork (claude replies): the `difit mcp` bridge (design §7).
 *
 * A stdio MCP server started by Claude Code. It declares the
 * `claude/channel` capability (and not the permission relay, R4.1), finds
 * the difit servers of its repository through the registry, and turns their
 * `channel` SSE events into `notifications/claude/channel`. stdout carries
 * JSON-RPC only: every log line goes to stderr and `mcp.log`.
 */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type ServerNotification,
  type ServerRequest,
  type ServerResult,
} from '@modelcontextprotocol/sdk/types.js';

import pkg from '../../../package.json' with { type: 'json' };
import type { ChannelEventPayload, ChannelMeta } from '../../types/claudeReplies.js';
import { getDifitStateDir } from '../hook-input.js';
import { appendHookLog } from '../snapshot-hook.js';

import { createDiscovery, type Discovery, type DiscoveryOptions } from './discovery.js';
import { INSTRUCTIONS } from './instructions.js';
import {
  createServerLink,
  type FetchLike,
  type ServerLink,
  type ServerLinkOptions,
} from './server-link.js';
import { createToolHandler, TOOL_DEFINITIONS } from './tools.js';

export const CHANNEL_NOTIFICATION = 'notifications/claude/channel';

/** `notifications/claude/channel` is a Claude Code extension, outside the SDK's union. */
type ChannelNotification = {
  method: typeof CHANNEL_NOTIFICATION;
  params: { content: string; meta: ChannelMeta };
};

type BridgeServer = Server<ServerRequest, ServerNotification | ChannelNotification, ServerResult>;

export type BridgeLog = (message: string) => void;

/** stderr plus `<stateDir>/mcp.log` (1 MB cap, last 500 lines kept), in order. */
export function createBridgeLogger(opts: {
  stderr?: NodeJS.WritableStream | null;
  file?: string | null;
}): BridgeLog {
  const stderr = opts.stderr === undefined ? process.stderr : opts.stderr;
  const file = opts.file === undefined ? join(getDifitStateDir(), 'mcp.log') : opts.file;
  let chain: Promise<void> = Promise.resolve();
  return (message) => {
    const line = `${new Date().toISOString()} [${process.pid}] ${message}`;
    try {
      stderr?.write(`difit mcp: ${message}\n`);
    } catch {
      // stderr gone: the log file still gets it.
    }
    if (file) chain = chain.then(() => appendHookLog(file, [line]));
  };
}

/** "~/tools/difit · 1a2b3c4d": the project dir, home-shortened, plus the session id prefix. */
export function bridgeLabel(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = homedir();
  const dir =
    home && (repoRoot === home || repoRoot.startsWith(`${home}/`))
      ? `~${repoRoot.slice(home.length)}`
      : repoRoot;
  const session = env.CLAUDE_CODE_SESSION_ID?.replace(/[^A-Za-z0-9]/g, '').slice(0, 8);
  return session ? `${dir} · ${session}` : dir;
}

export interface BridgeOptions {
  repoRoot: string;
  port?: number | undefined;
  transport: Transport;
  env?: NodeJS.ProcessEnv;
  log?: BridgeLog;
  fetch?: FetchLike;
  /** Writing to Claude Code failed: its stdio is gone. */
  onFatal?: (error: unknown) => void;
  /** Tests: registry dir, poll interval, health check… */
  discovery?: Partial<Omit<DiscoveryOptions, 'repoRoot' | 'port' | 'onAdd' | 'log'>>;
  link?: Partial<Pick<ServerLinkOptions, 'backoffMs' | 'idleTimeoutMs' | 'restTimeoutMs'>>;
}

export interface Bridge {
  readonly server: BridgeServer;
  readonly id: string;
  readonly label: string;
  /** Resolves once discovery started (after the client's `initialized`). */
  readonly discovering: Promise<void>;
  links(): ServerLink[];
  close(): Promise<void>;
}

export async function startBridge(opts: BridgeOptions): Promise<Bridge> {
  const log = opts.log ?? createBridgeLogger({});
  const env = opts.env ?? process.env;
  const id = randomBytes(8).toString('hex');
  const label = bridgeLabel(opts.repoRoot, env);
  const links = new Map<string, ServerLink>();
  let closed = false;

  const server: BridgeServer = new Server(
    { name: 'difit', version: pkg.version },
    {
      capabilities: { experimental: { 'claude/channel': {} }, tools: {} },
      instructions: INSTRUCTIONS,
    },
  );

  const tools = createToolHandler({ links: () => [...links.values()], log });

  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOL_DEFINITIONS }));
  server.setRequestHandler(CallToolRequestSchema, (request) =>
    tools.call(request.params.name, request.params.arguments),
  );

  const deliver = async (payload: ChannelEventPayload, link: ServerLink) => {
    tools.remember(payload.threadIds, link);
    try {
      await server.notification({
        method: CHANNEL_NOTIFICATION,
        params: { content: payload.content, meta: payload.meta },
      });
    } catch (error) {
      opts.onFatal?.(error);
      throw error;
    }
    const count = payload.threadIds.length;
    log(
      `${link.server}: delivered ${payload.requestId} (${count} thread${count === 1 ? '' : 's'})`,
    );
  };

  let discovery: Discovery | null = null;
  let resolveDiscovering: () => void = () => {};
  const discovering = new Promise<void>((resolve) => {
    resolveDiscovering = resolve;
  });

  const startDiscovery = async () => {
    if (discovery || closed) return;
    const d = createDiscovery({
      ...opts.discovery,
      repoRoot: opts.repoRoot,
      port: opts.port,
      log,
      onAdd(entry, key) {
        const link = createServerLink({
          ...opts.link,
          entry,
          bridge: { id, kind: 'mcp', label },
          onChannel: deliver,
          onDead: () => d.markDead(key),
          log,
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        });
        links.set(key, link);
        link.start();
        return {
          close() {
            link.close();
            links.delete(key);
          },
        };
      },
    });
    discovery = d;
    try {
      await d.start();
    } catch (error) {
      log(`discovery failed to start: ${error instanceof Error ? error.message : String(error)}`);
    }
    resolveDiscovering();
  };

  // Start looking for servers once Claude Code is there to receive events.
  server.oninitialized = () => {
    const client = server.getClientVersion();
    log(
      `initialized by ${client ? `${client.name} ${client.version}` : 'an unknown client'}; repository ${opts.repoRoot}${opts.port === undefined ? '' : `, port ${opts.port}`}`,
    );
    void startDiscovery();
  };

  await server.connect(opts.transport);

  return {
    server,
    id,
    label,
    discovering,
    links: () => [...links.values()],
    async close() {
      if (closed) return;
      closed = true;
      discovery?.close();
      for (const link of links.values()) link.close();
      links.clear();
      resolveDiscovering();
      await server.close().catch(() => {});
    },
  };
}
