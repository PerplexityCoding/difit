import type { SnapshotInfo, SnapshotResult, SnapshotTrigger } from '../../types/localHistory.js';

import { readSnapshotConfig, type SnapshotConfig } from './config.js';
import { GitError, runGit } from './git-exec.js';
import { applyPrune, deleteSnapshotRefs, listLiveWorktreeIds, planPrune } from './prune.js';
import type { RepoContext } from './repo-context.js';
import { buildWorkingTree, TooManyUntrackedError } from './working-tree.js';

const SNAPSHOT_REF_ROOT = 'refs/difit/wip/';
export const EMPTY_TREE_SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

const UNBORN_GROUP = 'unborn';
const SEQ_PAD = 4;
const SHORT_SHA_LENGTH = 7;
const MAX_LABEL_LENGTH = 80;
const MAX_CREATE_ATTEMPTS = 5;
const FORMAT_VERSION = '1';
const SNAPSHOT_IDENTITY = { name: 'difit', email: 'difit@localhost' };
const TRIGGERS: readonly SnapshotTrigger[] = ['stop', 'prompt', 'cli', 'ui'];

// ---------------------------------------------------------------------------
// Ref layout: refs/difit/wip/<worktree-id>/<head-sha|unborn>/<seq>

export function snapshotGroupPrefix(worktreeId: string, headSha: string | null): string {
  return `${SNAPSHOT_REF_ROOT}${worktreeId}/${headSha ?? UNBORN_GROUP}/`;
}

export function snapshotRef(worktreeId: string, headSha: string | null, seq: number): string {
  return `${snapshotGroupPrefix(worktreeId, headSha)}${String(seq).padStart(SEQ_PAD, '0')}`;
}

export function parseSnapshotRef(
  ref: string,
): { worktreeId: string; headSha: string | null; seq: number } | null {
  if (!ref.startsWith(SNAPSHOT_REF_ROOT)) return null;
  const parts = ref.slice(SNAPSHOT_REF_ROOT.length).split('/');
  if (parts.length !== 3) return null;
  const [worktreeId, head, seqText] = parts;
  if (!worktreeId || !head || !seqText || !/^\d+$/.test(seqText)) return null;
  if (head !== UNBORN_GROUP && !/^[0-9a-f]{40,64}$/.test(head)) return null;
  const seq = Number(seqText);
  if (!Number.isSafeInteger(seq) || seq < 1) return null;
  return { worktreeId, headSha: head === UNBORN_GROUP ? null : head, seq };
}

// ---------------------------------------------------------------------------
// Commit message format

/** Single line, control characters stripped, whitespace collapsed, at most 80 characters. */
export function sanitizeLabel(label: string | null | undefined): string | null {
  if (!label) return null;
  const firstLine = label.split(/\r?\n/).find((line) => line.trim() !== '') ?? '';
  const cleaned = firstLine.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ');
  const chars = Array.from(cleaned.trim());
  if (chars.length === 0) return null;
  return chars.length > MAX_LABEL_LENGTH
    ? `${chars
        .slice(0, MAX_LABEL_LENGTH - 1)
        .join('')
        .trimEnd()}…`
    : chars.join('');
}

export function formatSnapshotMessage(meta: {
  seq: number;
  label: string | null;
  trigger: SnapshotTrigger;
  sessionId: string | null;
  skippedFiles: number;
}): string {
  const subject = `difit wip #${meta.seq}${meta.label ? `: ${meta.label}` : ''}`;
  const trailers = [`Difit-Snapshot: ${FORMAT_VERSION}`, `Difit-Trigger: ${meta.trigger}`];
  if (meta.sessionId) trailers.push(`Difit-Session: ${meta.sessionId}`);
  if (meta.skippedFiles > 0) trailers.push(`Difit-Skipped-Files: ${meta.skippedFiles}`);
  return `${subject}\n\n${trailers.join('\n')}\n`;
}

function parseTrailers(body: string): Map<string, string> {
  const trailers = new Map<string, string>();
  for (const line of body.split('\n')) {
    const match = /^([A-Za-z][A-Za-z0-9-]*):\s*(.*?)\s*$/.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) trailers.set(match[1], match[2]);
  }
  return trailers;
}

function parseLabel(subject: string): string | null {
  const match = /^difit wip #\d+(?:: (.*))?$/.exec(subject);
  return match?.[1] ? match[1] : null;
}

const LIST_FORMAT = [
  '%(refname)',
  '%(objectname)',
  '%(tree)',
  '%(parent)',
  '%(committerdate:unix)',
  '%(contents:subject)',
  '%(contents:body)',
].join('%00');

/**
 * Parses `git for-each-ref --format=<LIST_FORMAT>%1e` output. Refs that aren't
 * snapshot refs and commits without a `Difit-Snapshot: 1` trailer are ignored.
 */
export function parseSnapshotRecords(output: string): SnapshotInfo[] {
  const snapshots: SnapshotInfo[] = [];
  for (const rawRecord of output.split('\x1e')) {
    // for-each-ref terminates every record with a newline after our separator.
    const record = rawRecord.replace(/^\n/, '');
    if (record.trim() === '') continue;
    const fields = record.split('\0');
    if (fields.length < 7) continue;
    const [ref = '', sha = '', treeSha = '', parents = '', unix = '', subject = ''] = fields;
    const body = fields.slice(6).join('\0');

    const location = parseSnapshotRef(ref);
    if (!location) continue;
    const trailers = parseTrailers(body);
    if (trailers.get('Difit-Snapshot') !== FORMAT_VERSION) continue;

    const trigger = trailers.get('Difit-Trigger');
    const skipped = Number(trailers.get('Difit-Skipped-Files') ?? '0');
    const seconds = Number(unix);
    snapshots.push({
      ref,
      sha,
      shortSha: sha.slice(0, SHORT_SHA_LENGTH),
      treeSha,
      baseHeadSha: parents.split(' ')[0] || null,
      worktreeId: location.worktreeId,
      seq: location.seq,
      label: parseLabel(subject),
      trigger: TRIGGERS.find((t) => t === trigger) ?? 'cli',
      sessionId: trailers.get('Difit-Session') || null,
      createdAt: new Date((Number.isFinite(seconds) ? seconds : 0) * 1000).toISOString(),
      skippedFiles: Number.isSafeInteger(skipped) && skipped > 0 ? skipped : 0,
    });
  }
  return snapshots;
}

function groupOf(snapshot: SnapshotInfo): string {
  return snapshotGroupPrefix(snapshot.worktreeId, snapshot.baseHeadSha);
}

function compareSnapshots(a: SnapshotInfo, b: SnapshotInfo): number {
  const ga = groupOf(a);
  const gb = groupOf(b);
  if (ga !== gb) return ga < gb ? -1 : 1;
  return a.seq - b.seq;
}

export type SnapshotScope = 'current' | 'worktree' | 'all';

/**
 * Lists snapshots with one `for-each-ref` call, sorted by group then seq
 * (numerically, so #10000 comes after #9999).
 *
 * - `current`: the current worktree and HEAD
 * - `worktree`: every group of the current worktree
 * - `all`: every worktree
 */
export async function listSnapshots(
  ctx: Pick<RepoContext, 'toplevel' | 'worktreeId' | 'headSha'>,
  scope: SnapshotScope,
): Promise<SnapshotInfo[]> {
  const pattern =
    scope === 'current'
      ? snapshotGroupPrefix(ctx.worktreeId, ctx.headSha)
      : scope === 'worktree'
        ? `${SNAPSHOT_REF_ROOT}${ctx.worktreeId}/`
        : SNAPSHOT_REF_ROOT;
  const output = await runGit(['for-each-ref', `--format=${LIST_FORMAT}%1e`, pattern], {
    cwd: ctx.toplevel,
    trim: false,
  });
  return parseSnapshotRecords(output)
    .filter((snapshot) => {
      // A ref whose group segment disagrees with the commit's parent wasn't written by us.
      const location = parseSnapshotRef(snapshot.ref);
      return location !== null && location.headSha === snapshot.baseHeadSha;
    })
    .sort(compareSnapshots);
}

// ---------------------------------------------------------------------------
// Creation

export interface CreateSnapshotOptions {
  label?: string | null;
  trigger: SnapshotTrigger;
  sessionId?: string | null;
  /** Hook mode skips with `disabled` unless difit.snapshot.enabled is true. */
  hookMode?: boolean;
  /** Pre-read config; read from git when omitted. */
  config?: SnapshotConfig;
  onWarning?: (message: string) => void;
}

function isRefRaceError(error: unknown): boolean {
  return error instanceof GitError && /reference already exists|cannot lock ref/.test(error.stderr);
}

/**
 * Creates a snapshot of the working tree for the current worktree and HEAD.
 * `ctx` must be fresh (resolved for this call), since HEAD may have moved.
 *
 * Concurrency relies on create-only ref updates: a process that loses the
 * race re-reads the group and either dedupes or takes the next seq.
 */
export async function createSnapshot(
  ctx: RepoContext,
  options: CreateSnapshotOptions,
): Promise<SnapshotResult> {
  const config =
    options.config ?? (await readSnapshotConfig(ctx, { onWarning: options.onWarning }));
  if (options.hookMode && !config.enabled) {
    return { status: 'skipped', reason: 'disabled' };
  }
  if (ctx.operationInProgress) {
    return {
      status: 'skipped',
      reason: 'operation-in-progress',
      detail: `${ctx.operationInProgress} in progress`,
    };
  }

  let treeSha: string;
  let skippedPaths: string[];
  try {
    ({ treeSha, skippedFiles: skippedPaths } = await buildWorkingTree(ctx, config));
  } catch (error) {
    if (error instanceof TooManyUntrackedError) {
      return { status: 'skipped', reason: 'too-many-untracked', detail: error.message };
    }
    throw error;
  }

  const cwd = ctx.toplevel;
  const headTree = ctx.headSha
    ? await runGit(['rev-parse', `${ctx.headSha}^{tree}`], { cwd })
    : EMPTY_TREE_SHA;
  const label = sanitizeLabel(options.label);
  const sessionId = options.sessionId?.trim() || null;

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
    const group = await listSnapshots(ctx, 'current');
    const latest = group.at(-1);
    if (latest?.treeSha === treeSha) {
      return { status: 'skipped', reason: 'unchanged', detail: `#${latest.seq}` };
    }
    if (!latest && treeSha === headTree) {
      return { status: 'skipped', reason: 'clean' };
    }

    const seq = (latest?.seq ?? 0) + 1;
    const ref = snapshotRef(ctx.worktreeId, ctx.headSha, seq);
    const seconds = Math.floor(Date.now() / 1000);
    const date = `@${seconds} +0000`;
    const sha = await runGit(
      [
        'commit-tree',
        '--no-gpg-sign',
        ...(ctx.headSha ? ['-p', ctx.headSha] : []),
        '-F',
        '-',
        treeSha,
      ],
      {
        cwd,
        // Explicit identity: works without user.name/email and with user.useConfigOnly.
        env: {
          GIT_AUTHOR_NAME: SNAPSHOT_IDENTITY.name,
          GIT_AUTHOR_EMAIL: SNAPSHOT_IDENTITY.email,
          GIT_AUTHOR_DATE: date,
          GIT_COMMITTER_NAME: SNAPSHOT_IDENTITY.name,
          GIT_COMMITTER_EMAIL: SNAPSHOT_IDENTITY.email,
          GIT_COMMITTER_DATE: date,
        },
        input: formatSnapshotMessage({
          seq,
          label,
          trigger: options.trigger,
          sessionId,
          skippedFiles: skippedPaths.length,
        }),
      },
    );

    try {
      // Empty old value: create-only, so a concurrent creator can't be overwritten.
      await runGit(['update-ref', '-m', 'difit snapshot', ref, sha, ''], { cwd });
    } catch (error) {
      if (isRefRaceError(error)) continue;
      throw error;
    }

    const snapshot: SnapshotInfo = {
      ref,
      sha,
      shortSha: sha.slice(0, SHORT_SHA_LENGTH),
      treeSha,
      baseHeadSha: ctx.headSha,
      worktreeId: ctx.worktreeId,
      seq,
      label,
      trigger: options.trigger,
      sessionId,
      createdAt: new Date(seconds * 1000).toISOString(),
      skippedFiles: skippedPaths.length,
    };
    let pruned = 0;
    try {
      pruned = await pruneSnapshots(ctx, config, { onWarning: options.onWarning });
    } catch (error) {
      // The snapshot exists; a failed prune is retried by the next one.
      (options.onWarning ?? ((m: string) => console.warn(m)))(
        `difit: snapshot prune failed (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    return { status: 'created', snapshot, pruned, skippedPaths };
  }

  return { status: 'skipped', reason: 'conflict' };
}

// ---------------------------------------------------------------------------
// Retention and cleanup

/** Applies the retention policy (see `planPrune`) in one atomic transaction. */
export async function pruneSnapshots(
  ctx: RepoContext,
  config: SnapshotConfig,
  options: { now?: number; onWarning?: (message: string) => void } = {},
): Promise<number> {
  if (ctx.operationInProgress) return 0;
  const [snapshots, liveWorktreeIds] = await Promise.all([
    listSnapshots(ctx, 'all'),
    listLiveWorktreeIds(ctx),
  ]);
  const plan = planPrune({
    snapshots,
    currentWorktreeId: ctx.worktreeId,
    currentHead: ctx.headSha,
    liveWorktreeIds,
    operationInProgress: ctx.operationInProgress,
    now: options.now ?? Date.now(),
    config,
  });
  return applyPrune(ctx, plan, { onWarning: options.onWarning });
}

/** `worktree`: every group of this worktree; `stale`: all but the current group; or one group. */
export type ClearScope = 'worktree' | 'stale' | { headSha: string | null };

export async function snapshotsToClear(
  ctx: RepoContext,
  scope: ClearScope,
): Promise<SnapshotInfo[]> {
  const snapshots = await listSnapshots(ctx, 'worktree');
  if (scope === 'worktree') return snapshots;
  if (scope === 'stale') return snapshots.filter((s) => s.baseHeadSha !== ctx.headSha);
  return snapshots.filter((s) => s.baseHeadSha === scope.headSha);
}

/** Deletes the selected snapshot refs at once. Throws if a ref changed meanwhile. */
export async function clearSnapshots(ctx: RepoContext, scope: ClearScope): Promise<number> {
  return deleteSnapshotRefs(ctx, await snapshotsToClear(ctx, scope));
}
