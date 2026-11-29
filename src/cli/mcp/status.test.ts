import { promises as fs } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registryFile, writeRegistryEntry } from '../../server/claude-replies/registry.js';
import { registerClaudeReplies, type ClaudeReplies } from '../../server/claude-replies/routes.js';
import {
  closeServer,
  createFakeComments,
  listenEphemeral,
  openSse,
  type SseClient,
} from '../../server/claude-replies/test-http.js';
import { BRIDGE_HEADERS, type RegistryEntry } from '../../types/claudeReplies.js';
import type { DiffResponse } from '../../types/diff.js';

import { formatStatusLine, runMcpStatus, type StatusEntry } from './status.js';

// happy-dom replaces the global fetch; the CLI runs on Node's (undici).
const { fetch: nodeFetch } = await import('undici');

const BRIDGE_TOKEN = 'b'.repeat(64);
const DIFF = { files: [] } as unknown as DiffResponse;

describe('formatStatusLine', () => {
  const base: StatusEntry = {
    file: '/state/servers/4966.json',
    state: 'live',
    reason: null,
    port: 4966,
    pid: 41233,
    repoRoot: '/home/me/tools/difit',
    startedAt: '2026-11-29T10:00:00.000Z',
    difitVersion: '1.0.0',
    bridges: [],
  };

  it('formats live, stale and invalid entries', () => {
    expect(formatStatusLine(base, '/home/me')).toBe(
      '4966  live  ~/tools/difit  pid 41233  bridges: none',
    );
    expect(
      formatStatusLine(
        {
          ...base,
          bridges: [
            { kind: 'mcp', label: '~/tools/difit · 1a2b', connectedAt: 'x', active: true },
            { kind: 'wait', label: '~/tools/difit', connectedAt: 'y', active: false },
          ],
        },
        '/home/me',
      ),
    ).toBe(
      '4966  live  ~/tools/difit  pid 41233  bridges: mcp ~/tools/difit · 1a2b (active), wait ~/tools/difit (standby)',
    );
    expect(formatStatusLine({ ...base, state: 'stale', reason: 'pid dead' }, '/other')).toBe(
      '4966  stale (pid dead)  /home/me/tools/difit  pid 41233',
    );
    expect(
      formatStatusLine(
        { ...base, state: 'invalid', reason: 'mode 644 is readable by group or others' },
        '/home/me',
      ),
    ).toBe('/state/servers/4966.json  invalid (mode 644 is readable by group or others)');
  });
});

describe('runMcpStatus', () => {
  let configDir: string;
  let repoRoot: string;
  let server: Server | undefined;
  let claude: ClaudeReplies | undefined;
  let stream: SseClient | undefined;
  let port: number;
  let out: string[];
  const previous = process.env.DIFIT_CONFIG_DIR;

  beforeEach(async () => {
    vi.stubGlobal('fetch', nodeFetch);
    configDir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-mcp-status-')));
    process.env.DIFIT_CONFIG_DIR = configDir;
    repoRoot = join(configDir, 'repo');
    await fs.mkdir(repoRoot);
    out = [];
  });

  afterEach(async () => {
    stream?.close();
    await claude?.stop();
    await closeServer(server);
    stream = claude = server = undefined;
    vi.unstubAllGlobals();
    if (previous === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = previous;
    await fs.rm(configDir, { recursive: true, force: true });
  });

  const entryFor = (over: Partial<RegistryEntry>): RegistryEntry => ({
    version: 1,
    port: 1,
    address: '127.0.0.1',
    pid: process.pid,
    repoRoot,
    worktreeId: null,
    bridgeToken: BRIDGE_TOKEN,
    startedAt: '2026-11-29T10:00:00.000Z',
    difitVersion: 'test',
    ...over,
  });

  const startDifit = async () => {
    const app = express();
    app.use(express.json());
    claude = registerClaudeReplies({
      app,
      comments: createFakeComments(DIFF).accessor,
      localHistory: { promptContext: () => undefined, takeSnapshot: async () => null },
      broadcast: () => {},
      repositoryPath: repoRoot,
      stdinMode: false,
      registry: false,
      tokens: { browser: 'a'.repeat(64), bridge: BRIDGE_TOKEN },
      onWarning: () => {},
    });
    ({ server, port } = await listenEphemeral(app));
    await claude.start({ port, address: '127.0.0.1', host: undefined });
    await writeRegistryEntry(entryFor({ port }));
  };

  const status = async (json = false) => {
    expect(await runMcpStatus({ json }, { home: '/nowhere', out: (l) => out.push(l) })).toBe(0);
    return out;
  };

  it('says so when no server is registered', async () => {
    expect(await status()).toEqual([
      `no difit server is registered (${join(configDir, 'state', 'servers')})`,
    ]);
  });

  it('lists a live server with its bridge clients, and stale entries with the reason', async () => {
    await startDifit();
    stream = await openSse({
      port,
      path: '/api/claude/bridge/stream',
      headers: {
        authorization: `Bearer ${BRIDGE_TOKEN}`,
        [BRIDGE_HEADERS.id]: 'bridge1',
        [BRIDGE_HEADERS.kind]: 'mcp',
        [BRIDGE_HEADERS.label]: '~/repo · 1a2b3c4d',
      },
    });
    expect(stream.status).toBe(200);
    // A dead pid, and a live pid whose port nobody answers on.
    await writeRegistryEntry(entryFor({ port: 2, pid: 2 ** 22 + 12_345 }));
    const closed = await listenEphemeral(express());
    await closeServer(closed.server);
    await writeRegistryEntry(entryFor({ port: closed.port }));

    const lines = await status();
    expect(lines).toHaveLength(3);
    expect(lines).toContain(
      `${port}  live  ${repoRoot}  pid ${process.pid}  bridges: mcp ~/repo · 1a2b3c4d (active)`,
    );
    expect(lines).toContain(`2  stale (pid dead)  ${repoRoot}  pid ${2 ** 22 + 12_345}`);
    expect(lines).toContain(`${closed.port}  stale (no answer)  ${repoRoot}  pid ${process.pid}`);
  });

  it('reports a reused port and a world-readable file', async () => {
    await startDifit();
    // Same port, another root: the server on it is not the one the file names.
    await writeRegistryEntry(entryFor({ port, repoRoot: '/elsewhere' }));
    await fs.writeFile(registryFile(9), '{}', { mode: 0o644 });
    await fs.chmod(registryFile(9), 0o644);

    const lines = await status();
    expect(lines).toContain(
      `${port}  stale (port reused by another server)  /elsewhere  pid ${process.pid}`,
    );
    expect(lines).toContain(
      `${registryFile(9)}  invalid (mode 644 is readable by group or others)`,
    );
  });

  it('--json prints the same data and never the bridge token', async () => {
    await startDifit();
    const [text = ''] = await status(true);
    expect(text).not.toContain(BRIDGE_TOKEN);
    const data = JSON.parse(text) as { registry: string; entries: StatusEntry[] };
    expect(data.registry).toBe(join(configDir, 'state', 'servers'));
    expect(data.entries).toEqual([
      {
        file: registryFile(port),
        state: 'live',
        reason: null,
        port,
        pid: process.pid,
        repoRoot,
        startedAt: '2026-11-29T10:00:00.000Z',
        difitVersion: 'test',
        bridges: [],
      },
    ]);
  });
});
