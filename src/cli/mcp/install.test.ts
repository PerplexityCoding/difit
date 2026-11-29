import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { CLAUDE_LAUNCH_COMMAND } from '../../types/claudeReplies.js';

import { CLAUDE_ALIAS, mergeMcpConfig, runMcpInstall, type InstallDeps } from './install.js';

const ENTRY = { command: '/usr/bin/node', args: ['/fork/dist/cli/index.js', 'mcp'] };

describe('mergeMcpConfig', () => {
  it('creates the file when it is absent or empty', () => {
    for (const existing of [null, '', '  \n']) {
      const result = mergeMcpConfig(existing, ENTRY);
      expect(result.kind).toBe('added');
      if (result.kind === 'invalid') throw new Error('unexpected');
      expect(JSON.parse(result.text)).toEqual({ mcpServers: { difit: ENTRY } });
      expect(result.text.endsWith('}\n')).toBe(true);
    }
  });

  it('keeps every other server and top-level key, in order', () => {
    const existing = JSON.stringify({
      $schema: 'x',
      mcpServers: { other: { command: 'other', args: [] }, zed: { url: 'http://z' } },
      extra: [1, 2],
    });
    const result = mergeMcpConfig(existing, ENTRY);
    expect(result.kind).toBe('added');
    if (result.kind === 'invalid') throw new Error('unexpected');
    const parsed = JSON.parse(result.text) as Record<string, Record<string, unknown>>;
    expect(Object.keys(parsed)).toEqual(['$schema', 'mcpServers', 'extra']);
    expect(Object.keys(parsed.mcpServers ?? {})).toEqual(['other', 'zed', 'difit']);
    expect(parsed.extra).toEqual([1, 2]);
  });

  it('reports an identical entry as unchanged and keeps the text as is', () => {
    const existing = `{"mcpServers":{"difit":${JSON.stringify(ENTRY)}}}`;
    expect(mergeMcpConfig(existing, ENTRY)).toMatchObject({ kind: 'unchanged', text: existing });
  });

  it('needs force for a differing entry', () => {
    const previous = { command: 'difit', args: ['mcp'] };
    const existing = JSON.stringify({ mcpServers: { difit: previous } });
    expect(mergeMcpConfig(existing, ENTRY)).toMatchObject({ kind: 'conflict', previous });
    const forced = mergeMcpConfig(existing, ENTRY, { force: true });
    expect(forced).toMatchObject({ kind: 'replaced', previous });
    if (forced.kind === 'invalid') throw new Error('unexpected');
    expect(JSON.parse(forced.text)).toEqual({ mcpServers: { difit: ENTRY } });
  });

  it('refuses invalid JSON and wrong shapes', () => {
    expect(mergeMcpConfig('{', ENTRY)).toMatchObject({ kind: 'invalid' });
    expect(mergeMcpConfig('[]', ENTRY)).toMatchObject({
      kind: 'invalid',
      error: 'the top level is not an object',
    });
    expect(mergeMcpConfig('{"mcpServers": []}', ENTRY)).toMatchObject({
      kind: 'invalid',
      error: '"mcpServers" is not an object',
    });
  });
});

describe('runMcpInstall', () => {
  let dir: string;
  let cliPath: string;
  let out: string[];
  let err: string[];
  const file = () => join(dir, '.mcp.json');

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-mcp-install-')));
    await fs.mkdir(join(dir, 'fork', 'dist', 'cli'), { recursive: true });
    cliPath = join(dir, 'fork', 'dist', 'cli', 'index.js');
    await fs.writeFile(cliPath, '');
    out = [];
    err = [];
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  const run = (opts: Parameters<typeof runMcpInstall>[0] = {}, deps: InstallDeps = {}) =>
    runMcpInstall(
      { repo: dir, ...opts },
      {
        cwd: () => dir,
        cliPath: () => cliPath,
        execPath: () => '/usr/bin/node',
        claudeVersion: async () => '2.1.332 (Claude Code)',
        isTracked: async () => false,
        out: (line) => out.push(line),
        err: (line) => err.push(line),
        ...deps,
      },
    );

  it('writes the entry with absolute paths and prints the launch command', async () => {
    expect(await run()).toBe(0);
    expect(JSON.parse(await fs.readFile(file(), 'utf8'))).toEqual({
      mcpServers: { difit: { command: '/usr/bin/node', args: [cliPath, 'mcp'] } },
    });
    expect(out).toEqual([
      `✔ .mcp.json: added difit → /usr/bin/node ${cliPath} mcp`,
      'Start Claude Code in this repository with:',
      `  ${CLAUDE_LAUNCH_COMMAND}`,
      'Suggested alias:',
      `  ${CLAUDE_ALIAS}`,
      'claude --version: 2.1.332 (Claude Code)',
      'Note: channels need a claude.ai login or a Console API key, and are a research preview.',
      'The first launch asks you to approve the project MCP server.',
    ]);
    expect(err).toEqual([]);
  });

  it('resolves the CLI path through symlinks (a global pnpm link, say)', async () => {
    const link = join(dir, 'difit-link.js');
    await fs.symlink(cliPath, link);
    expect(await run({}, { cliPath: () => link })).toBe(0);
    const written = JSON.parse(await fs.readFile(file(), 'utf8')) as {
      mcpServers: { difit: { args: string[] } };
    };
    expect(written.mcpServers.difit.args).toEqual([cliPath, 'mcp']);
  });

  it('merges into an empty file and into one with other servers', async () => {
    await fs.writeFile(file(), '');
    expect(await run()).toBe(0);
    expect(Object.keys(JSON.parse(await fs.readFile(file(), 'utf8')) as object)).toEqual([
      'mcpServers',
    ]);

    await fs.writeFile(file(), JSON.stringify({ mcpServers: { other: { command: 'x' } }, k: 1 }));
    expect(await run()).toBe(0);
    expect(JSON.parse(await fs.readFile(file(), 'utf8'))).toEqual({
      mcpServers: {
        other: { command: 'x' },
        difit: { command: '/usr/bin/node', args: [cliPath, 'mcp'] },
      },
      k: 1,
    });
  });

  it('leaves an up-to-date file untouched', async () => {
    expect(await run()).toBe(0);
    const compact = JSON.stringify(JSON.parse(await fs.readFile(file(), 'utf8')));
    await fs.writeFile(file(), compact);
    out = [];
    expect(await run()).toBe(0);
    expect(await fs.readFile(file(), 'utf8')).toBe(compact);
    expect(out[0]).toBe(`✔ .mcp.json: difit is up to date → /usr/bin/node ${cliPath} mcp`);
  });

  it('--print shows the result and writes nothing', async () => {
    expect(await run({ print: true })).toBe(0);
    await expect(fs.access(file())).rejects.toThrow();
    expect(out[0]).toBe(`${file()} would contain (--print: nothing written):`);
    expect(out.join('\n')).toContain(`"${cliPath}"`);
    expect(out).toContain(`  ${CLAUDE_LAUNCH_COMMAND}`);
  });

  it('needs --force to replace a differing entry, and shows the difference', async () => {
    const original = JSON.stringify({ mcpServers: { difit: { command: 'difit', args: ['mcp'] } } });
    await fs.writeFile(file(), original);

    expect(await run()).toBe(1);
    expect(await fs.readFile(file(), 'utf8')).toBe(original);
    expect(err[0]).toBe(`✖ ${file()} already has a different "difit" entry:`);
    expect(err).toContain('  -   "command": "difit",');
    expect(err).toContain('  +   "command": "/usr/bin/node",');
    expect(err.at(-1)).toBe('  Run again with --force to replace it.');
    expect(out).toEqual([]);

    err = [];
    expect(await run({ force: true })).toBe(0);
    expect(out[0]).toBe(`✔ .mcp.json: replaced difit → /usr/bin/node ${cliPath} mcp`);
    expect(JSON.parse(await fs.readFile(file(), 'utf8'))).toEqual({
      mcpServers: { difit: { command: '/usr/bin/node', args: [cliPath, 'mcp'] } },
    });
  });

  it('refuses to touch an invalid .mcp.json', async () => {
    await fs.writeFile(file(), '{ "mcpServers": ');
    expect(await run({ force: true })).toBe(1);
    expect(await fs.readFile(file(), 'utf8')).toBe('{ "mcpServers": ');
    expect(err[0]).toMatch(/not valid JSON .*nothing was written/);
  });

  it('warns when claude is missing, and still succeeds', async () => {
    expect(await run({}, { claudeVersion: async () => null })).toBe(0);
    expect(out.some((line) => line.startsWith('claude --version'))).toBe(false);
    expect(err).toEqual([
      '⚠ claude not found on PATH (or `claude --version` failed): install Claude Code first.',
    ]);
  });

  it('warns when git tracks .mcp.json', async () => {
    expect(await run({}, { isTracked: async () => true })).toBe(0);
    expect(err[0]).toMatch(/^⚠ \.mcp\.json is tracked by git/);
  });

  it('refuses a CLI that is not the build (pnpm dev through tsx)', async () => {
    expect(await run({}, { cliPath: () => join(dir, 'src', 'cli', 'index.ts') })).toBe(1);
    expect(err[0]).toMatch(/is not the built CLI/);
    await expect(fs.access(file())).rejects.toThrow();
  });
});
