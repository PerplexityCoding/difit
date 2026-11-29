import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Bridge } from './bridge.js';
import { createMcpCommand, runMcpBridge } from './index.js';

describe('createMcpCommand', () => {
  it('describes `difit mcp` and its options', () => {
    const command = createMcpCommand();
    expect(command.name()).toBe('mcp');
    const help = command.helpInformation();
    expect(help).toContain('Claude Code');
    expect(help).toContain('--repo <path>');
    expect(help).toContain('--port <port>');
  });

  it('has install and status subcommands that parse their own options', () => {
    const command = createMcpCommand();
    expect(command.helpInformation()).toMatch(/install \[options\][\s\S]*status \[options\]/);
    const install = command.commands.find((c) => c.name() === 'install');
    const status = command.commands.find((c) => c.name() === 'status');
    expect(install?.helpInformation()).toContain('--force');
    expect(status?.helpInformation()).toContain('--json');

    let seen: unknown;
    install?.action((opts: unknown) => {
      seen = opts;
    });
    command.action(() => {
      seen = 'bridge';
    });
    command.parse(['install', '--repo', '/x', '--print'], { from: 'user' });
    expect(seen).toEqual({ repo: '/x', print: true });
  });

  it('rejects a bad port', () => {
    const command = createMcpCommand()
      .exitOverride()
      .configureOutput({ writeErr: () => {} });
    command.action(() => {});
    expect(() => command.parse(['--port', 'abc'], { from: 'user' })).toThrow(/port number/);
  });
});

describe('runMcpBridge', () => {
  let configDir: string;
  let bridge: Bridge | undefined;
  const previous = process.env.DIFIT_CONFIG_DIR;

  beforeEach(async () => {
    configDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-mcp-run-')));
    process.env.DIFIT_CONFIG_DIR = configDir;
  });

  afterEach(async () => {
    await bridge?.close();
    bridge = undefined;
    if (previous === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = previous;
    await fs.rm(configDir, { recursive: true, force: true });
  });

  it('keeps stdout for JSON-RPC only and exits 0 when stdin closes', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const written: string[] = [];
    stdout.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')));
    const logs: string[] = [];
    const exit = vi.fn();

    bridge = await runMcpBridge({
      repo: configDir,
      stdin,
      stdout,
      env: {},
      log: (m) => logs.push(m),
      exit,
    });
    expect(written).toEqual([]);
    expect(logs.some((m) => m.startsWith('started'))).toBe(true);

    stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: LATEST_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'test', version: '1' },
        },
      })}\n`,
    );
    await vi.waitFor(() => expect(written.join('')).toContain('\n'));
    const lines = written.join('').trim().split('\n');
    expect(lines).toHaveLength(1);
    const response = JSON.parse(lines[0] ?? '') as {
      id: number;
      result: { protocolVersion: string; capabilities: Record<string, unknown> };
    };
    expect(response.id).toBe(1);
    expect(response.result.protocolVersion).toBe(LATEST_PROTOCOL_VERSION);
    expect(response.result.capabilities.experimental).toEqual({ 'claude/channel': {} });

    stdin.end();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(exit).toHaveBeenCalledTimes(1);
  });
});
