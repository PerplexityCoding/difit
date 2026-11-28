/**
 * difit fork (claude replies): `difit mcp [--repo <path>] [--port <n>]`, the
 * stdio MCP server that `.mcp.json` runs for Claude Code (design §7).
 *
 * stdout is the JSON-RPC channel: nothing else may be written to it.
 */
import type { Readable, Writable } from 'node:stream';

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Command, InvalidArgumentError } from 'commander';

import { createBridgeLogger, startBridge, type Bridge, type BridgeLog } from './bridge.js';
import { resolveBridgeRepo } from './discovery.js';

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new InvalidArgumentError('must be a port number');
  }
  return port;
}

export interface RunMcpOptions {
  repo?: string | undefined;
  port?: number | undefined;
  stdin?: Readable;
  stdout?: Writable;
  env?: NodeJS.ProcessEnv;
  log?: BridgeLog;
  /** Called once, when the bridge has shut down. */
  exit?: (code: number) => void;
  /** Real runs only: signal and unhandled-error handlers on `process`. */
  processHandlers?: boolean;
}

export async function runMcpBridge(opts: RunMcpOptions = {}): Promise<Bridge> {
  const stdin: Readable = opts.stdin ?? process.stdin;
  const stdout: Writable = opts.stdout ?? process.stdout;
  const env = opts.env ?? process.env;
  const log = opts.log ?? createBridgeLogger({});
  const exit = opts.exit ?? ((code: number) => process.exit(code));

  const repoRoot = await resolveBridgeRepo({ repo: opts.repo, env });
  const transport = new StdioServerTransport(stdin, stdout);

  let shuttingDown = false;
  let bridge: Bridge | null = null;
  const shutdown = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`stopping (${reason})`);
    void (bridge?.close() ?? Promise.resolve()).finally(() => exit(0));
  };

  bridge = await startBridge({
    repoRoot,
    port: opts.port,
    transport,
    env,
    log,
    onFatal: () => shutdown('Claude Code is gone'),
  });

  // Claude Code closes stdin, or (as the spike showed) sends a signal.
  stdin.once('end', () => shutdown('stdin closed'));
  stdin.once('close', () => shutdown('stdin closed'));
  stdout.on('error', (error: NodeJS.ErrnoException) => {
    shutdown(`stdout ${error.code ?? 'error'}`);
  });
  if (opts.processHandlers) {
    process.once('SIGTERM', () => shutdown('SIGTERM'));
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGHUP', () => shutdown('SIGHUP'));
    // Log and stay alive: a bug in one link must not take the session's tools down.
    process.on('uncaughtException', (error) => log(`uncaught: ${error.stack ?? error.message}`));
    process.on('unhandledRejection', (reason) => log(`unhandled rejection: ${String(reason)}`));
  }
  log(`started (bridge ${bridge.id}, ${bridge.label})`);
  return bridge;
}

export function createMcpCommand(): Command {
  return new Command('mcp')
    .description(
      'Run the stdio MCP server that lets Claude Code answer difit review comments (started by Claude Code from .mcp.json)',
    )
    .option(
      '--repo <path>',
      'repository whose difit servers to attach to (default: the project dir)',
    )
    .option('--port <port>', 'attach to the difit server on this port only', parsePort)
    .action(async (options: { repo?: string; port?: number }) => {
      try {
        await runMcpBridge({ repo: options.repo, port: options.port, processHandlers: true });
      } catch (error) {
        process.stderr.write(
          `difit mcp: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        process.exit(1);
      }
    });
}
