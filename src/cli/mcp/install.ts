/**
 * difit fork (claude replies): `difit mcp install [--print] [--force] [--repo]`
 * (design §10, R11.1, R11.2).
 *
 * Merges a `difit` entry into the project's `.mcp.json` with absolute paths
 * (`process.execPath` and the realpath of the running CLI), because `difit` on
 * PATH may be the npm release, which has no `mcp` command. Every other server
 * and top-level key is kept; a differing `difit` entry is replaced only with
 * `--force`.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { CLAUDE_LAUNCH_COMMAND } from '../../types/claudeReplies.js';

import { resolveBridgeRepo } from './discovery.js';

const execFileAsync = promisify(execFile);

const MCP_CONFIG_FILE = '.mcp.json';
const MCP_SERVER_NAME = 'difit';
export const CLAUDE_ALIAS = `alias claude-difit='${CLAUDE_LAUNCH_COMMAND}'`;

export interface McpServerEntry {
  command: string;
  args: string[];
}

export type MergeResult =
  | { kind: 'added' | 'unchanged' | 'replaced'; text: string; previous?: unknown }
  | { kind: 'conflict'; text: string; previous: unknown }
  | { kind: 'invalid'; error: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, i) => sameJson(value, b[i]))
    );
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => Object.hasOwn(b, key) && sameJson(a[key], b[key]))
  );
}

/**
 * Pure merge of `.mcp.json` text (null when the file is absent). `text` is
 * what the file would contain after the merge (for a conflict: with `--force`).
 */
export function mergeMcpConfig(
  existing: string | null,
  entry: McpServerEntry,
  opts: { force?: boolean } = {},
): MergeResult {
  let config: Record<string, unknown> = {};
  if (existing !== null && existing.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch (error) {
      return {
        kind: 'invalid',
        error: `not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      };
    }
    if (!isPlainObject(parsed)) return { kind: 'invalid', error: 'the top level is not an object' };
    config = parsed;
  }

  const servers = config.mcpServers ?? {};
  if (!isPlainObject(servers)) return { kind: 'invalid', error: '"mcpServers" is not an object' };

  const previous = servers[MCP_SERVER_NAME];
  const text = `${JSON.stringify(
    { ...config, mcpServers: { ...servers, [MCP_SERVER_NAME]: entry } },
    null,
    2,
  )}\n`;

  if (previous === undefined) return { kind: 'added', text };
  if (sameJson(previous, entry)) return { kind: 'unchanged', text: existing ?? text, previous };
  return opts.force ? { kind: 'replaced', text, previous } : { kind: 'conflict', text, previous };
}

/** `- old` / `+ new` lines for a replaced or conflicting entry. */
function describeEntryChange(previous: unknown, next: McpServerEntry): string[] {
  const lines = (value: unknown) => JSON.stringify(value, null, 2).split('\n');
  return [...lines(previous).map((l) => `  - ${l}`), ...lines(next).map((l) => `  + ${l}`)];
}

function formatEntry(entry: McpServerEntry): string {
  return [entry.command, ...entry.args].join(' ');
}

export interface InstallOptions {
  print?: boolean;
  force?: boolean;
  repo?: string | undefined;
}

export interface InstallDeps {
  cwd?: () => string;
  /** The running CLI entry (default: `process.argv[1]`), resolved through realpath. */
  cliPath?: () => string | undefined;
  execPath?: () => string;
  /** `claude --version` (null when `claude` isn't on PATH or fails). */
  claudeVersion?: () => Promise<string | null>;
  /** Whether git tracks `.mcp.json` in `repoRoot`. */
  isTracked?: (repoRoot: string, file: string) => Promise<boolean>;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

async function defaultClaudeVersion(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync('claude', ['--version'], { timeout: 10_000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function defaultIsTracked(repoRoot: string, file: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['ls-files', '--error-unmatch', '--', file], {
      cwd: repoRoot,
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Runs `difit mcp install`; returns the exit code. */
export async function runMcpInstall(opts: InstallOptions, deps: InstallDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => console.log(line));
  const err = deps.err ?? ((line: string) => console.error(line));
  const cwd = (deps.cwd ?? (() => process.cwd()))();

  const rawCli = (deps.cliPath ?? (() => process.argv[1]))();
  if (!rawCli) {
    err('✖ cannot tell where the difit CLI is (process.argv[1] is empty)');
    return 1;
  }
  const cliPath = await fs.realpath(resolve(cwd, rawCli)).catch(() => resolve(cwd, rawCli));
  if (!cliPath.endsWith('.js')) {
    err(`✖ ${cliPath} is not the built CLI. Run \`pnpm build\`, then`);
    err('  node <fork>/dist/cli/index.js mcp install');
    return 1;
  }

  const entry: McpServerEntry = {
    command: (deps.execPath ?? (() => process.execPath))(),
    args: [cliPath, 'mcp'],
  };
  const repoRoot = await resolveBridgeRepo({ repo: opts.repo, env: {}, cwd });
  const file = join(repoRoot, MCP_CONFIG_FILE);

  const existing = await readOptional(file);
  const merged = mergeMcpConfig(existing, entry, { force: opts.force });
  if (merged.kind === 'invalid') {
    err(`✖ ${file}: ${merged.error}. Fix it by hand, nothing was written.`);
    return 1;
  }
  if (merged.kind === 'conflict') {
    err(`✖ ${file} already has a different "${MCP_SERVER_NAME}" entry:`);
    for (const line of describeEntryChange(merged.previous, entry)) err(line);
    err('  Run again with --force to replace it.');
    return 1;
  }

  if (opts.print && merged.kind === 'unchanged') {
    out(`✔ ${MCP_CONFIG_FILE}: ${MCP_SERVER_NAME} is up to date → ${formatEntry(entry)}`);
  } else if (opts.print) {
    out(`${file} would contain (--print: nothing written):`);
    for (const line of merged.text.trimEnd().split('\n')) out(`  ${line}`);
  } else if (merged.kind === 'unchanged') {
    out(`✔ ${MCP_CONFIG_FILE}: ${MCP_SERVER_NAME} is up to date → ${formatEntry(entry)}`);
  } else {
    await fs.writeFile(file, merged.text, 'utf8');
    const verb = merged.kind === 'replaced' ? 'replaced' : 'added';
    out(`✔ ${MCP_CONFIG_FILE}: ${verb} ${MCP_SERVER_NAME} → ${formatEntry(entry)}`);
    if (merged.kind === 'replaced') {
      for (const line of describeEntryChange(merged.previous, entry)) out(line);
    }
  }

  if (await (deps.isTracked ?? defaultIsTracked)(repoRoot, MCP_CONFIG_FILE)) {
    err(
      `⚠ ${MCP_CONFIG_FILE} is tracked by git, and the ${MCP_SERVER_NAME} entry holds paths ` +
        'of this machine: keep that change out of your commits.',
    );
  }

  out('Start Claude Code in this repository with:');
  out(`  ${CLAUDE_LAUNCH_COMMAND}`);
  out('Suggested alias:');
  out(`  ${CLAUDE_ALIAS}`);
  const version = await (deps.claudeVersion ?? defaultClaudeVersion)();
  if (version) out(`claude --version: ${version}`);
  else err('⚠ claude not found on PATH (or `claude --version` failed): install Claude Code first.');
  out('Note: channels need a claude.ai login or a Console API key, and are a research preview.');
  out('The first launch asks you to approve the project MCP server.');
  return 0;
}
