/**
 * `difit snapshot --hook`: run from Claude Code's `UserPromptSubmit` and `Stop`
 * hooks. It never writes to stdout (a `UserPromptSubmit` hook's stdout goes
 * into Claude's context), never throws and never sets a failing exit status
 * (exit 2 would block the prompt or the stop). Every run appends one line to
 * `<stateDir>/snapshot.log` instead.
 */
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';

import { readSnapshotConfig } from '../server/local-history/config.js';
import { resolveRepoContext } from '../server/local-history/repo-context.js';
import { createSnapshot } from '../server/local-history/snapshot-store.js';
import type { SnapshotResult } from '../types/localHistory.js';

import { parseHookInput, resolveHookLabel, triggerForEvent } from './hook-input.js';

const HOOK_LOG_MAX_BYTES = 1024 * 1024;
const HOOK_LOG_KEEP_LINES = 500;

export interface SnapshotHookOptions {
  readStdin: () => Promise<string>;
  /** Used when the payload has no `cwd`. */
  fallbackCwd: () => string;
  stateDir: string;
  logLimits?: { maxBytes: number; keepLines: number };
}

function oneLine(text: string): string {
  return text.replace(/\s*[\r\n]+\s*/g, ' ').trim();
}

function errorMessage(error: unknown): string {
  return oneLine(error instanceof Error ? error.message : String(error));
}

function describeResult(result: SnapshotResult): string {
  if (result.status === 'skipped') {
    return `skipped ${result.reason}${result.detail ? ` (${oneLine(result.detail)})` : ''}`;
  }
  const { snapshot } = result;
  return (
    `created #${snapshot.seq} ${snapshot.shortSha}` +
    (result.pruned > 0 ? `, pruned ${result.pruned}` : '') +
    (result.skippedPaths.length > 0 ? `, left out ${result.skippedPaths.length} files` : '') +
    (snapshot.label ? ` — ${snapshot.label}` : '')
  );
}

/**
 * Appends lines to the log. When the file has grown past `maxBytes`, it is
 * first cut down to its last `keepLines` lines. Failures are swallowed.
 */
export async function appendHookLog(
  file: string,
  lines: string[],
  limits = { maxBytes: HOOK_LOG_MAX_BYTES, keepLines: HOOK_LOG_KEEP_LINES },
): Promise<void> {
  try {
    await fs.mkdir(dirname(file), { recursive: true });
    const size = await fs.stat(file).then(
      (stat) => stat.size,
      () => 0,
    );
    if (size > limits.maxBytes) {
      const kept = (await fs.readFile(file, 'utf8'))
        .split('\n')
        .filter((line) => line !== '')
        .slice(-limits.keepLines);
      await fs.writeFile(file, kept.map((line) => `${line}\n`).join(''));
    }
    await fs.appendFile(file, lines.map((line) => `${line}\n`).join(''));
  } catch {
    // Diagnostics only: a hook must never fail because of its log.
  }
}

export async function runSnapshotHook(options: SnapshotHookOptions): Promise<void> {
  const startedAt = new Date();
  const warnings: string[] = [];
  const onWarning = (message: string) => warnings.push(oneLine(message));
  let event = '-';
  let session = '-';
  let where = '-';
  let outcome = 'error: unknown';

  try {
    const input = parseHookInput(await options.readStdin());
    event = input.event ?? '-';
    session = input.sessionId ?? '-';
    const cwd = input.cwd ?? options.fallbackCwd();
    where = cwd;

    const ctx = await resolveRepoContext(cwd);
    if (!ctx) {
      outcome = 'skipped not-a-repo';
      return;
    }
    where = ctx.toplevel;

    const config = await readSnapshotConfig(ctx, { onWarning });
    if (!config.enabled) {
      // Checked before the label state so disabled repos leave no trace.
      outcome = 'skipped disabled';
      return;
    }

    let label: string | null = null;
    try {
      label = await resolveHookLabel(input, { stateDir: options.stateDir });
    } catch (error) {
      onWarning(`label state: ${errorMessage(error)}`);
    }

    const trigger = triggerForEvent(input.event);
    const result = await createSnapshot(ctx, {
      // A prompt snapshot holds the edits made by hand *before* that prompt, so
      // it stays unlabelled (shown as "(your edits)"); the prompt names the Stop.
      label: trigger === 'prompt' ? null : label,
      trigger,
      sessionId: input.sessionId,
      hookMode: true,
      config,
      onWarning,
    });
    outcome = describeResult(result);
  } catch (error) {
    outcome = `error: ${errorMessage(error)}`;
  } finally {
    const prefix = `${startedAt.toISOString()} ${event} session=${session}`;
    const elapsed = Date.now() - startedAt.getTime();
    await appendHookLog(
      join(options.stateDir, 'snapshot.log'),
      [
        `${prefix} ${where} ${outcome} (${elapsed} ms)`,
        ...warnings.map((warning) => `${prefix} warning: ${warning}`),
      ],
      options.logLimits,
    );
  }
}
