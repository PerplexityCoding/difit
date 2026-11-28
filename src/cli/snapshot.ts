import { Command } from 'commander';

import { readSnapshotConfig, type SnapshotConfig } from '../server/local-history/config.js';
import { runGit, tryRunGit } from '../server/local-history/git-exec.js';
import { deleteSnapshotRefs } from '../server/local-history/prune.js';
import { resolveRepoContext, type RepoContext } from '../server/local-history/repo-context.js';
import {
  createSnapshot,
  listSnapshots,
  pruneSnapshots,
  snapshotsToClear,
} from '../server/local-history/snapshot-store.js';
import {
  EMPTY_TREE_SHA,
  type SnapshotInfo,
  type SnapshotResult,
  type SnapshotSkipReason,
} from '../types/localHistory.js';

import { getDifitStateDir, readStdin } from './hook-input.js';
import { runSnapshotHook } from './snapshot-hook.js';
import { promptUser } from './utils.js';

export interface SnapshotCommandDeps {
  /** Directory the repository is resolved from (default: process.cwd()). */
  cwd?: () => string;
  /** Yes/no prompt (default: the shared `promptUser`, Enter = yes). */
  confirm?: (message: string) => Promise<boolean>;
  /** Whether a prompt can be answered (default: stdin is a TTY). */
  isInteractive?: () => boolean;
  /** Hook payload source for `--hook` (default: stdin). */
  readStdin?: () => Promise<string>;
  /** Hook log and label state directory (default: `getDifitStateDir()`). */
  stateDir?: () => string;
}

const EXCLUDE_HINT = '   Add them to .gitignore or difit.snapshot.exclude.';
const MAX_LISTED_PATHS = 5;

class CliError extends Error {}

function formatBytes(bytes: number): string {
  const units: Array<[number, string]> = [
    [1024 ** 3, 'GiB'],
    [1024 ** 2, 'MiB'],
    [1024, 'KiB'],
  ];
  for (const [size, unit] of units) {
    if (bytes >= size && bytes % size === 0) return `${bytes / size} ${unit}`;
  }
  return `${bytes} bytes`;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatLocalTime(iso: string): string {
  const d = new Date(iso);
  return (
    `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
    `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
  );
}

function describeOperation(ctx: RepoContext): string {
  return `${ctx.operationInProgress ?? 'operation'} in progress`;
}

const SKIP_MESSAGES: Record<SnapshotSkipReason, (detail?: string) => string> = {
  unchanged: (detail) => `⏭  skipped: no changes since ${detail ?? 'the last snapshot'}`,
  clean: () => '⏭  skipped: the working tree matches HEAD',
  'operation-in-progress': (detail) => `⏭  skipped: ${detail ?? 'an operation is in progress'}`,
  'too-many-untracked': (detail) => `⚠  skipped: ${detail ?? 'too many untracked files'}`,
  disabled: () => '⏭  skipped: automatic snapshots are disabled in this repository',
  'not-a-repo': () => '⏭  skipped: not inside a git work tree',
  conflict: () => '⚠  skipped: other processes kept taking the next snapshot number; try again',
};

async function requireRepo(cwd: string): Promise<RepoContext> {
  const ctx = await resolveRepoContext(cwd);
  if (!ctx) throw new CliError(`not inside a git work tree: ${cwd}`);
  return ctx;
}

async function countChangedFiles(ctx: RepoContext, from: string, to: string): Promise<number> {
  const output = await runGit(['diff-tree', '-r', '-z', '--name-only', '--no-renames', from, to], {
    cwd: ctx.toplevel,
    trim: false,
  });
  return output.split('\0').filter(Boolean).length;
}

async function describeCreated(
  ctx: RepoContext,
  result: Extract<SnapshotResult, { status: 'created' }>,
  config: SnapshotConfig,
): Promise<string[]> {
  const { snapshot } = result;
  const group = await listSnapshots(ctx, 'current');
  const previous = group.filter((s) => s.seq < snapshot.seq).at(-1);
  const from = previous?.sha ?? snapshot.baseHeadSha ?? EMPTY_TREE_SHA;
  const changed = await countChangedFiles(ctx, from, snapshot.sha);
  const against = previous ? `vs #${previous.seq}` : snapshot.baseHeadSha ? 'vs HEAD' : 'in total';
  const lines = [
    `📸 snapshot #${snapshot.seq} ${snapshot.shortSha} (${plural(changed, 'file')} changed ${against})` +
      (snapshot.label ? ` — ${snapshot.label}` : ''),
  ];
  if (result.skippedPaths.length > 0) {
    const shown = result.skippedPaths.slice(0, MAX_LISTED_PATHS).join(', ');
    const more = result.skippedPaths.length - MAX_LISTED_PATHS;
    lines.push(
      `⚠  left out ${plural(result.skippedPaths.length, 'untracked file')} over ` +
        `difit.snapshot.maxFileSize (${formatBytes(config.maxFileSize)}): ${shown}` +
        (more > 0 ? ` (+${more} more)` : ''),
      EXCLUDE_HINT,
    );
  }
  if (result.pruned > 0) lines.push(`🧹 pruned ${plural(result.pruned, 'old snapshot')}`);
  return lines;
}

function describeSkipped(result: Extract<SnapshotResult, { status: 'skipped' }>): string[] {
  const lines = [SKIP_MESSAGES[result.reason](result.detail)];
  if (result.reason === 'too-many-untracked') lines.push(EXCLUDE_HINT);
  return lines;
}

function formatSnapshotRow(snapshot: SnapshotInfo): string {
  return [
    `  #${String(snapshot.seq).padEnd(4)}`,
    snapshot.shortSha,
    formatLocalTime(snapshot.createdAt),
    snapshot.trigger.padEnd(6),
    snapshot.label ?? '',
  ]
    .join('  ')
    .trimEnd();
}

async function headSubject(ctx: RepoContext, sha: string): Promise<string | null> {
  return tryRunGit(['log', '-1', '--format=%s', sha], { cwd: ctx.toplevel });
}

/** Wraps an action: known failures print `Error: …` and set exit code 1. */
function run<Args extends unknown[]>(
  action: (...args: Args) => Promise<void>,
): (...args: Args) => Promise<void> {
  return async (...args) => {
    try {
      await action(...args);
    } catch (error) {
      // CliError and GitError messages are already user-facing (git's first stderr line).
      console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
  };
}

export function createSnapshotCommand(deps: SnapshotCommandDeps = {}): Command {
  const cwd = deps.cwd ?? (() => process.cwd());
  const confirm = deps.confirm ?? promptUser;
  const isInteractive = deps.isInteractive ?? (() => Boolean(process.stdin.isTTY));
  const warn = (message: string) => console.error(message);

  const snapshot = new Command('snapshot')
    .description('Record the working tree as a private snapshot (refs/difit/wip/...)')
    .enablePositionalOptions()
    .option('--label <text>', 'label shown next to the snapshot')
    .option('--json', 'print the result as JSON')
    .option('-q, --quiet', 'print nothing unless there is an error')
    .option('--hook', 'run as a Claude Code hook: read the hook JSON on stdin, print nothing')
    .action(
      run(async (opts: { label?: string; json?: boolean; quiet?: boolean; hook?: boolean }) => {
        if (opts.hook) {
          // Never throws and never prints (see snapshot-hook.ts).
          await runSnapshotHook({
            readStdin: deps.readStdin ?? (() => readStdin()),
            fallbackCwd: cwd,
            stateDir: (deps.stateDir ?? getDifitStateDir)(),
          });
          return;
        }
        const ctx = await requireRepo(cwd());
        const config = await readSnapshotConfig(ctx, { onWarning: warn });
        const result = await createSnapshot(ctx, {
          label: opts.label,
          trigger: 'cli',
          config,
          onWarning: warn,
        });
        if (opts.json) {
          console.log(JSON.stringify(result));
          return;
        }
        if (opts.quiet) return;
        const lines =
          result.status === 'created'
            ? await describeCreated(ctx, result, config)
            : describeSkipped(result);
        for (const line of lines) console.log(line);
      }),
    );

  snapshot
    .command('list')
    .description('List the snapshots of the current HEAD (--all: every group of this worktree)')
    .option('--all', 'include groups from previous HEADs')
    .option('--json', 'print JSON')
    .action(
      run(async (opts: { all?: boolean; json?: boolean }) => {
        const ctx = await requireRepo(cwd());
        const config = await readSnapshotConfig(ctx, { onWarning: warn });
        const snapshots = await listSnapshots(ctx, opts.all ? 'worktree' : 'current');
        if (opts.json) {
          console.log(
            JSON.stringify({
              enabled: config.enabled,
              worktreeId: ctx.worktreeId,
              headSha: ctx.headSha,
              branch: ctx.branch,
              snapshots,
            }),
          );
          return;
        }

        console.log(
          config.enabled
            ? 'automatic snapshots: on'
            : 'automatic snapshots: off (turn on with `difit snapshot enable`)',
        );
        const where = ctx.branch ? `on ${ctx.branch}` : 'detached';
        const headLabel = ctx.headSha ? `HEAD ${ctx.headSha.slice(0, 7)} ${where}` : 'unborn HEAD';
        const current = snapshots.filter((s) => s.baseHeadSha === ctx.headSha);
        console.log(`${headLabel} — ${plural(current.length, 'snapshot')}`);
        for (const s of current) console.log(formatSnapshotRow(s));

        const stale = new Map<string | null, SnapshotInfo[]>();
        for (const s of snapshots) {
          if (s.baseHeadSha === ctx.headSha) continue;
          stale.set(s.baseHeadSha, [...(stale.get(s.baseHeadSha) ?? []), s]);
        }
        for (const [head, group] of stale) {
          const subject = head ? await headSubject(ctx, head) : null;
          const name = head ? `previous HEAD ${head.slice(0, 7)}` : 'previous unborn HEAD';
          console.log(
            `${name}${subject ? ` "${subject}"` : ''} — ${plural(group.length, 'snapshot')}`,
          );
          for (const s of group) console.log(formatSnapshotRow(s));
        }
      }),
    );

  snapshot
    .command('prune')
    .description('Apply the retention policy now')
    .option('--json', 'print JSON')
    .action(
      run(async (opts: { json?: boolean }) => {
        const ctx = await requireRepo(cwd());
        const config = await readSnapshotConfig(ctx, { onWarning: warn });
        if (ctx.operationInProgress) {
          if (opts.json) {
            console.log(JSON.stringify({ pruned: 0, skipped: 'operation-in-progress' }));
          } else {
            console.log(`⏭  prune skipped: ${describeOperation(ctx)}`);
          }
          return;
        }
        const pruned = await pruneSnapshots(ctx, config, { onWarning: warn });
        if (opts.json) console.log(JSON.stringify({ pruned }));
        else console.log(`🧹 pruned ${plural(pruned, 'snapshot')}`);
      }),
    );

  snapshot
    .command('clear')
    .description('Delete every snapshot of this worktree (--stale: only previous HEADs)')
    .option('--stale', 'only delete groups from previous HEADs')
    .option('-y, --yes', 'do not ask for confirmation')
    .action(
      run(async (opts: { stale?: boolean; yes?: boolean }) => {
        const ctx = await requireRepo(cwd());
        const targets = await snapshotsToClear(ctx, opts.stale ? 'stale' : 'worktree');
        if (targets.length === 0) {
          console.log('nothing to clear');
          return;
        }
        const what = `${plural(targets.length, 'snapshot')}${opts.stale ? ' from previous HEADs' : ''}`;
        if (!opts.yes) {
          if (!isInteractive()) {
            throw new CliError(`refusing to delete ${what} without confirmation; pass --yes`);
          }
          if (!(await confirm(`Delete ${what} in worktree ${ctx.worktreeId}? [Y/n] `))) {
            console.log('cancelled');
            return;
          }
        }
        // Delete exactly what was confirmed; a ref that changed meanwhile aborts it all.
        const deleted = await deleteSnapshotRefs(ctx, targets);
        console.log(`🗑  deleted ${plural(deleted, 'snapshot')}`);
      }),
    );

  snapshot
    .command('enable')
    .description('Turn on automatic (hook) snapshots for this repository')
    .action(
      run(async () => {
        const ctx = await requireRepo(cwd());
        await runGit(['config', '--local', 'difit.snapshot.enabled', 'true'], {
          cwd: ctx.toplevel,
        });
        console.log(`automatic snapshots: on for ${ctx.toplevel}`);
      }),
    );

  snapshot
    .command('disable')
    .description('Turn off automatic (hook) snapshots for this repository')
    .action(
      run(async () => {
        const ctx = await requireRepo(cwd());
        // Exit status 5 just means the key wasn't set.
        await tryRunGit(['config', '--local', '--unset-all', 'difit.snapshot.enabled'], {
          cwd: ctx.toplevel,
        });
        const config = await readSnapshotConfig(ctx, { onWarning: warn });
        if (config.enabled) {
          // Still on through global/system config: override it locally.
          await runGit(['config', '--local', 'difit.snapshot.enabled', 'false'], {
            cwd: ctx.toplevel,
          });
        }
        console.log(`automatic snapshots: off for ${ctx.toplevel}`);
      }),
    );

  return snapshot;
}
