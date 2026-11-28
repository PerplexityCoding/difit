# Design Document

## Overview

This document covers two features for the difit fork:

1. **Local history (snapshots):** private commits of the full working tree, stored under `refs/difit/wip/...`, taken per Claude turn by Claude Code hooks, by `difit snapshot`, or by a UI button.
2. **Timeline:** a vertical history rail on the right of the diff (files | diff | history). It is a straight line of clickable points, newest at the top (live → snapshots → commits), alongside the existing revision selector.

Both features live in new modules. The existing code only gains wiring: a `registerLocalHistory()` call in `server.ts`, a `<TimelineRail>` element in `App.tsx`, a subcommand in `cli/index.ts`, an optional live-tree resolver in `GitDiffParser`, one SSE event type, and one static-bridge route.

## Review of the Proposed Approach

The proposal was checked against the code and in a scratch repository (git 2.56). Where this design departs from it:

| Proposal | Verdict | Why / what changes |
| --- | --- | --- |
| Temp index: `GIT_INDEX_FILE=<tmp> git add -A && git write-tree` | **Keep, refine** | Copy the real index into the temp file first so git reuses its stat cache. Measured on this repo: 4 ms vs 45 ms from an empty index, and the gap grows with repo size. Use `add -u`, then an explicit, filtered list of untracked files, so the size limits (R6) and exclusions can apply. Put the temp index in `os.tmpdir()`, not in `.git/`: the `DOT`/`WORKING` file watcher watches `.` recursively and would fire a spurious "reload" for any new file under `.git/` outside `objects/`, `refs/`, `logs/`. |
| `git commit-tree -p HEAD` so each snapshot is a normal commitish | **Keep** | Verified: `GitDiffParser.parseDiff` handles snapshot shas through its commit-to-commit branch unchanged, and `snap^` is HEAD for `git show`/`git log`. Set the author/committer through env (`difit <difit@localhost>`) so a missing `user.name` or `user.useConfigOnly` can't break it. Pass `--no-gpg-sign` defensively: git 2.56 didn't sign with `commit.gpgSign=true`, but that's cheap insurance. Unborn HEAD → no `-p`. |
| Refs `refs/difit/wip/<HEAD-sha>/<n>` | **Change** | Verified: refs are **shared by all worktrees**. Two worktrees on the same commit (the normal state right after `git worktree add`) would mix histories. The path becomes `refs/difit/wip/<worktree-id>/<head-sha\|unborn>/<seq>`. |
| Timestamp and label "kept for each" | **Store in the commit** | Committer date = timestamp; the subject line carries the label; trailers carry the trigger and session. One source of truth, read in a single `git for-each-ref` call, no metadata file to drift. |
| CLI "talks to the running server if there is one, works on its own otherwise" | **Change: always in-process** | There's no server discovery today (`difit comment` needs `--port`). Git is the source of truth, so the CLI always writes the snapshot itself, and every running server notices the ref change through its watcher (R13). This removes the two code paths, the port discovery and the race between 2 instances. The UI button calls the same core on the server. |
| Watcher-debounced fallback for manual edits | **Drop; use a `UserPromptSubmit` hook instead** | A debounced watcher snapshots mid-edit states, splits one Claude turn into several points, and only works while a server runs. A second hook on `UserPromptSubmit` snapshots right *before* each turn: your manual edits between turns become exactly one point (Stop N → Prompt N+1), and it is skipped automatically when you didn't touch anything (dedupe). The `ui` button and `difit snapshot` cover the rest. |
| "Once HEAD moves, delete the snapshots based on the old HEAD" | **Soften (configurable)** | HEAD also moves on `git pull --rebase`, amend, `checkout` round-trips and `stash`+`checkout`. The working changes survive those, but immediate deletion would lose their history. Default: keep at most 2 stale groups for up to 7 days, shown as collapsed sections in the rail with a delete button for manual cleanup; `maxStaleGroups=0` gives the requested behaviour. Never prune during a rebase or merge. |
| Snapshot → live diff via the existing `.` target | **Fix required** | Verified: `git diff <snapshot>` (working tree vs commit) reports an untracked file that is inside the snapshot as **deleted**, because the real index doesn't track it. `HEAD → .` hides untracked files unless they were intent-to-added, while `HEAD → snapshot` shows them. The `.` target therefore diffs against an ephemeral **live tree** built the same way as a snapshot (R9). Comments stay keyed as `<base>-WORKING`. |
| Extend `/api/revisions` or add an endpoint | **New endpoint** | `GET /api/timeline` in a new route module keeps `RevisionsResponse` and `server.ts` untouched (fork hygiene). |
| Live updates over `/api/watch` | **Keep** | Add a `timelineChanged` event to the `WatchEvent` union and broadcast it with the existing `FileWatcherService.broadcast()`. The timeline hook opens its own `EventSource` on `/api/watch`, so `useFileWatch` is not modified. |

## Architecture

```
                     ┌──────────────────────── git repository ────────────────────────┐
 Claude Code hooks   │  refs/difit/wip/<wt>/<head>/<seq> ──▶ snapshot commit           │
 (Stop, UserPrompt-  │                                        tree   = working tree    │
  Submit)            │                                        parent = HEAD at time    │
     │               │                                        msg    = label+trailers  │
     ▼               └──────────────▲───────────────────────────────▲─────────────────┘
 difit snapshot ──▶ local-history core (src/server/local-history/)  │ watch <common-dir>
 (src/cli/snapshot.ts)  repo-context · working-tree · snapshot-store │ (refs/difit, HEAD,
                        prune · config                              │  packed-refs, reftable)
                                 ▲                                  │
 difit server (server.ts) ── registerLocalHistory() ── routes ── snapshot-watcher
                                 │   GET /api/timeline                  │ timelineChanged
                                 │   POST /api/snapshots                ▼
                                 └── parser.setLiveTreeResolver()   /api/watch (SSE)
                                                                        │
 React client ── <TimelineRail> ── useTimeline (fetch + EventSource) ◀───┘
                     │ onSelectDiff(selection)
                     ▼
              App.handleRevisionChange()  (existing)
```

### Module Layout (all new unless marked)

```
src/types/localHistory.ts                 shared types (server + client)
src/server/local-history/
  git-exec.ts            execFile wrapper: argv-only, env sanitising, stdin input
  repo-context.ts        toplevel, gitdir, common dir, worktree id, HEAD state, in-progress op
  config.ts              read difit.snapshot.* via `git config --get[-all]`
  working-tree.ts        buildWorkingTree(): temp index → tree sha (+ skipped files)
  snapshot-store.ts      list/parse/create snapshots, commit message format
  prune.ts               planPrune() (pure) + applyPrune() (update-ref --stdin)
  timeline.ts            buildTimeline(): commits + snapshots + live point
  snapshot-watcher.ts    @parcel/watcher on common dir → debounced fingerprint check
  routes.ts              registerLocalHistory(app, ctx) → { start, stop }
  test-repo.ts           test helper: temp repos and worktrees (test-only)
src/cli/snapshot.ts                       `difit snapshot` commander command
src/cli/hook-input.ts                     parse Claude Code hook stdin JSON, label state
src/client/components/timeline/
  TimelineRail.tsx       container: right-hand rail, collapse state, data, selection, toolbar
  TimelineTrack.tsx      presentational vertical line + points (newest on top)
  TimelinePoint.tsx      single row (commit / snapshot / live) + tooltip
  StaleGroupSection.tsx  collapsed previous-HEAD group with delete button
  snapshotPromptNote.ts  module-level lookup: sha → "difit snapshot #n" note for prompts
  useTimeline.ts         fetch /api/timeline, subscribe to timelineChanged
  useTimelineHotkeys.ts  `<` / `>` navigation
  timelineSelection.ts   pure mapping: clicks ⇄ DiffSelection ⇄ highlight
```

Edits to existing files (complete list):

| File | Change |
| --- | --- |
| `src/server/server.ts` | import + `const localHistory = registerLocalHistory({ ..., enabled: !options.stdinDiff })` + `await localHistory.start()` after listen; pass `localHistory.promptContext(currentCommentSelection)` to `formatCommentsOutput` in `/api/comments-output` and `outputFinalComments` (about 7 lines) |
| `src/server/git-diff.ts` | optional `liveTreeResolver` field + setter; `.` branch uses it when it returns a tree (about 8 lines) |
| `src/types/watch.ts` | `TimelineChangedWatchEvent` added to the `WatchEvent` union |
| `src/cli/index.ts` | `.addCommand(createSnapshotCommand())`; skip `handleUntrackedFiles` when the target is `.` |
| `src/client/App.tsx` | import + `<TimelineRail …/>` right after `</main>`, inside the existing `flex flex-1` row; `note: getSnapshotPromptNote(...)` in the copy-prompt contexts (about 5 lines) |
| `src/utils/commentFormatting.ts` | optional `note?: string` on `CommentPromptDiffContext`, appended to the diff header; optional `context` parameter on `formatCommentsOutput` |
| `src/site/utils/staticApiBridge.ts` | `/api/timeline` → 404 (explicit, like `/api/revisions`) |
| `src/client/components/HelpModal.tsx` | 1 row for `<` / `>` (optional, task 4.6) |

## Components and Interfaces

### 1. Data Models (`src/types/localHistory.ts`)

```typescript
export type SnapshotTrigger = 'stop' | 'prompt' | 'cli' | 'ui';

export interface SnapshotInfo {
  ref: string;              // refs/difit/wip/<wt>/<head>/<seq>
  sha: string;              // full commit sha
  shortSha: string;         // 7 chars (same length the diff pipeline returns)
  treeSha: string;
  baseHeadSha: string | null; // parent; null when created on an unborn HEAD
  worktreeId: string;
  seq: number;
  label: string | null;
  trigger: SnapshotTrigger;
  sessionId: string | null;
  createdAt: string;        // ISO 8601, from committer date
  skippedFiles: number;     // untracked files left out (size limit)
}

export type SnapshotSkipReason =
  | 'unchanged'             // same tree as latest snapshot in group
  | 'clean'                 // group empty and tree == HEAD^{tree}
  | 'operation-in-progress' // rebase/merge/cherry-pick/revert
  | 'too-many-untracked'
  | 'disabled'              // hook mode only: difit.snapshot.enabled is not true
  | 'not-a-repo'            // hook mode only
  | 'conflict';             // ref race lost 5 times in a row (very unlikely)

export type SnapshotResult =
  | { status: 'created'; snapshot: SnapshotInfo; pruned: number }
  | { status: 'skipped'; reason: SnapshotSkipReason; detail?: string };

export interface TimelineCommitPoint {
  kind: 'commit';
  id: string;               // full sha
  sha: string;
  shortSha: string;
  parentSha: string | null; // first parent; null for root commit
  subject: string;
  committedAt: string;
  isHead: boolean;
  isMergeBase: boolean;
}

export interface TimelineSnapshotPoint {
  kind: 'snapshot';
  id: string;               // full sha
  snapshot: SnapshotInfo;
}

export interface TimelineLivePoint {
  kind: 'live';
  id: 'live';
  sameAsPrevious: boolean;  // live tree == previous point's tree
  untrackedIncluded: boolean; // false when the R6 limit forced the fallback
  warning: string | null;
}

export type TimelinePoint = TimelineCommitPoint | TimelineSnapshotPoint | TimelineLivePoint;

export interface TimelineResponse {
  version: 1;
  head: {
    sha: string | null;     // null when unborn
    branch: string | null;  // null when detached or unborn
    detached: boolean;
    unborn: boolean;
  };
  baseRef: string | null;   // e.g. "origin/main"
  points: TimelinePoint[];  // oldest → newest; last is always the live point (the rail renders reversed, newest on top)
  omittedCommits: number;   // older branch commits not returned
  operationInProgress: 'rebase' | 'merge' | 'cherry-pick' | 'revert' | null;
  staleGroups: TimelineStaleGroup[]; // newest first; shown collapsed below the history
  fingerprint: string;      // same value as `timelineChanged.fingerprint`, so the client can skip refetches
}

export interface TimelineStaleGroup {
  headSha: string | null;   // null for the 'unborn' group
  headShortSha: string | null;
  headSubject: string | null; // null if the old HEAD commit is no longer reachable
  snapshots: SnapshotInfo[];  // oldest → newest
  expiresAt: string;          // newest.createdAt + staleTtl
}
```

`TimelineChangedWatchEvent` (added to `src/types/watch.ts`):

```typescript
interface TimelineChangedWatchEvent {
  type: 'timelineChanged';
  fingerprint: string;      // headSha + snapshot shas; lets clients skip refetches
  timestamp: string;
}
```

### 2. Snapshot Core (`src/server/local-history/`)

```typescript
interface RepoContext {
  toplevel: string;
  gitDir: string;           // per-worktree (absolute)
  commonDir: string;        // shared (absolute)
  worktreeId: string;       // 'main', or 'wt-<name>' for .git/worktrees/<name> (see Ref Layout)
  headSha: string | null;
  branch: string | null;
  operationInProgress: TimelineResponse['operationInProgress'];
}

interface SnapshotConfig {
  enabled: boolean;         // difit.snapshot.enabled        (false: automatic/hook snapshots are opt-in per repo)
  maxPerHead: number;       // difit.snapshot.maxPerHead     (50)
  maxStaleGroups: number;   // difit.snapshot.maxStaleGroups (2)
  staleTtlMs: number;       // difit.snapshot.staleTtl       (7d; accepts "7d", "24h", "30m", "0")
  maxUntrackedFiles: number;// difit.snapshot.maxUntrackedFiles (5000)
  maxFileSize: number;      // difit.snapshot.maxFileSize    (5 MiB; accepts "5m")
  exclude: string[];        // difit.snapshot.exclude        (multi-valued pathspecs)
}

function resolveRepoContext(cwd: string): Promise<RepoContext | null>;
function readSnapshotConfig(ctx: RepoContext): Promise<SnapshotConfig>;

interface WorkingTreeResult {
  treeSha: string;
  skippedFiles: string[];   // over maxFileSize
}
// Throws TooManyUntrackedError when the limit is exceeded.
function buildWorkingTree(ctx: RepoContext, config: SnapshotConfig): Promise<WorkingTreeResult>;

function listSnapshots(ctx: RepoContext, scope: 'current' | 'worktree' | 'all'): Promise<SnapshotInfo[]>;
function createSnapshot(
  ctx: RepoContext,
  opts: { label?: string; trigger: SnapshotTrigger; sessionId?: string },
): Promise<SnapshotResult>;
function clearSnapshots(ctx: RepoContext, scope: 'worktree' | 'stale' | { headSha: string | null }): Promise<number>;

interface PrunePlan { deleteRefs: Array<{ ref: string; sha: string; reason: string }> }
// Pure: no git access, fully unit-testable.
function planPrune(input: {
  snapshots: SnapshotInfo[];      // all groups, all worktrees
  currentWorktreeId: string;
  currentHead: string | null;
  liveWorktreeIds: Set<string>;
  now: number;
  config: SnapshotConfig;
}): PrunePlan;
function applyPrune(ctx: RepoContext, plan: PrunePlan): Promise<number>;
```

### 3. CLI (`src/cli/snapshot.ts`)

```
difit snapshot [--label <text>] [--json] [--quiet] [--hook]
difit snapshot list [--all] [--json]
difit snapshot prune [--json]
difit snapshot clear [--stale] [--yes]
difit snapshot enable | disable          # sets/unsets difit.snapshot.enabled in .git/config
```

Output examples:

```
$ difit snapshot --label "after refactor"
📸 snapshot #4 a1b2c3d (3 files changed vs #3) — after refactor
$ difit snapshot
⏭  skipped: no changes since #4
$ difit snapshot
⚠  skipped: 12 431 untracked files exceed difit.snapshot.maxUntrackedFiles (5000)
   biggest: data/ (12 102), .venv/ (301). Add them to .gitignore or difit.snapshot.exclude.
```

`--hook` reads the hook JSON from stdin (`hook_event_name`, `session_id`, `cwd`, `prompt`), maps `UserPromptSubmit → prompt` and `Stop → stop`, and then:

- never writes to stdout: for `UserPromptSubmit`, stdout is injected into Claude's context;
- always exits 0: exit 2 would block the stop or prompt;
- appends one line per run to `~/.difit/state/snapshot.log` (honours `DIFIT_CONFIG_DIR`);
- persists `{ sessionId → label }` in `~/.difit/state/labels.json` (bounded to 50 entries), so the `Stop` snapshot inherits the prompt label. The `prompt` snapshot itself is unlabelled: it holds the manual edits made before the prompt. The file lives outside the repo so it never triggers the file watcher.

### 4. Claude Code Hook Configuration

Automatic snapshots are **opt-in per repository**: run `difit snapshot enable` once in each project you want them in. The hook can then go in either place:

- `<project>/.claude/settings.local.json`: only that project runs the hook (recommended while it's a single project);
- `~/.claude/settings.json`: every project runs it, but it does nothing where snapshots aren't enabled, and outside git repos.

```json
{
  "hooks": {
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "difit snapshot --hook", "timeout": 15 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "difit snapshot --hook", "timeout": 15 }
        ]
      }
    ]
  }
}
```

`difit` on `PATH` must be **the fork**, not the npm release: run `pnpm build && pnpm link --global` in the fork, or use `node /home/yves/tools/difit/dist/cli/index.js snapshot --hook` as the command.

**Verified 2026-11-28 (task 6.3)** with real `claude -p` turns (Claude Code, Haiku) in two scratch repos, using the hook block above with the absolute `node …/dist/cli/index.js` command (no `difit` on `PATH`, no global link):

- Enabled repo, turn 1 "create hello.txt", a manual edit (`notes.txt`), turn 2 "append bye", turn 3 a read-only question. `difit snapshot list` gave `#1 stop`, `#2 prompt`, `#3 stop`. `#1→#2` changed only `notes.txt` (the manual edit) and `#2→#3` only `hello.txt`. Turn 1's prompt snapshot was skipped as `clean`, and both turn 3 hooks as `unchanged (#3)`. `git status` was unchanged (the files stayed untracked, the index untouched, no stash).
- Non-enabled repo: both hooks logged `skipped disabled`, no refs were created, and no label was written for that session.
- The payload fields (`hook_event_name`, `session_id`, `cwd`, `prompt`) are as assumed. `--resume` keeps the `session_id`, so `Stop` inherits the label.
- Each hook run took 12–66 ms, so the 15 s `timeout` leaves plenty of margin. No defaults changed.
- **Labels (settled 2026-11-28):** the first run labelled the `prompt` snapshot with the prompt being submitted, so `#2` read "Append a second line 'bye'…" while its diff was `notes.txt`. Since then, `prompt` snapshots are unlabelled (shown as "(your edits)", decision 8), and the prompt names only the `Stop` snapshot of that turn (R4.5 updated).

### 5. Server Routes (`src/server/local-history/routes.ts`)

```typescript
export function registerLocalHistory(deps: {
  app: Express;
  parser: GitDiffParser;
  fileWatcher: FileWatcherService;   // for broadcast()
  repositoryPath: string;
  invalidateDiffCache: () => void;
  enabled: boolean;                  // false in stdin / --pr mode
}): { start(): Promise<void>; stop(): Promise<void> };
```

| Method & path | Request | Response |
| --- | --- | --- |
| `GET /api/timeline` | — | `TimelineResponse` |
| `POST /api/snapshots` | `{ label?: string }` | `SnapshotResult` (201 when created, 200 when skipped) |
| `DELETE /api/snapshots/groups/:head` | `:head` = old HEAD sha or `unborn`; refuses the current group (409) | `{ deleted: number }` |

`registerLocalHistory()` installs `parser.setLiveTreeResolver(...)` right away (it resolves the repo context lazily). `server.ts` registers it before computing the initial diff, which runs before `listen()`; otherwise a `difit .` with only untracked changes would start as "No differences found". `start()` runs one prune and starts `snapshot-watcher`. `server.ts` always calls `registerLocalHistory` and passes `enabled: !options.stdinDiff`. When disabled, both routes answer 400 (mirroring `/api/revisions`) and `start()` is a no-op.

### 6. Snapshot Watcher (`snapshot-watcher.ts`)

- Subscribes with `@parcel/watcher` to `<commonDir>`, ignoring `objects/**`, `logs/**`, `lfs/**`, `hooks/**`. The relevant paths are `refs/difit/wip/<wt>/**`, `packed-refs`, `reftable/**` (reftable backend), the worktree's `HEAD` (`<gitDir>/HEAD`, which is inside `commonDir` for linked worktrees), and the current branch's ref file.
- On a relevant event, it debounces 250 ms, recomputes the fingerprint (`git rev-parse -q --verify HEAD` + `git for-each-ref --format=%(objectname) refs/difit/wip/<wt>/<head>/`), and broadcasts `timelineChanged` only when the fingerprint changed. Unrelated `packed-refs` rewrites (fetch, gc) cost one cheap check and no event.
- It also calls `invalidateDiffCache()` when HEAD changed, which keeps the existing cache coherent.
- Watching the common dir (not `.git` of a linked worktree) is required, because the refs live there.
- If the watcher fails to start (unsupported platform), it logs a warning and the timeline still works, with updates on manual refresh.
- **Found while implementing (inotify backend, `@parcel/watcher` 2.5.6):** when git creates a chain of directories at once (`refs/difit/wip/<wt>/<head>/` with the very first snapshot, or again after `git pack-refs` removed the empty dirs), only the top directory gets a watch. Later refs below it go unreported. The watcher therefore treats `refs/difit`, `refs/difit/wip` and `refs/difit/wip/<wt>` as relevant, and resubscribes (a fresh scan) when one of them is created, followed by one check.

### 7. Live Tree Resolver (change in `git-diff.ts`)

```typescript
// git-diff.ts (added)
private liveTreeResolver: (() => Promise<string | null>) | null = null;
setLiveTreeResolver(fn: (() => Promise<string | null>) | null): void { this.liveTreeResolver = fn; }

// in parseDiff, branch `targetCommitish === '.'`:
const liveTree = await this.liveTreeResolver?.();
diffArgs = liveTree ? [effectiveBaseCommitish, liveTree] : [effectiveBaseCommitish];
```

The resolver calls `buildWorkingTree()`. It returns `null` on `TooManyUntrackedError` (fallback, R9.2) and records the warning that `/api/timeline` exposes on the live point. The `resolvedCommit` label, `targetCommitish: '.'`, blob reads from the filesystem, line counts and `.gitattributes` handling are unchanged. **Behaviour change:** in this fork, untracked non-ignored files now always appear in `difit .`, and the startup untracked-files prompt is skipped in that mode (decision 6).

### 8. Timeline Client

```typescript
// useTimeline.ts
function useTimeline(): {
  timeline: TimelineResponse | null;   // null → render nothing
  isLoading: boolean;
  refresh: () => Promise<void>;
  takeSnapshot: (label?: string) => Promise<SnapshotResult | null>;
};

// timelineSelection.ts (pure)
type TimelineSelectionState =
  | { kind: 'none' }
  | { kind: 'single'; pointId: string }
  | { kind: 'range'; anchorId: string; otherId: string };

function previousSelectionBase(points: TimelinePoint[], index: number): string; // sha or EMPTY_TREE
function selectionForState(points: TimelinePoint[], s: TimelineSelectionState): DiffSelection | null;
function stateFromDisplayedDiff(points: TimelinePoint[], base: string, target: string): TimelineSelectionState;
function applyClick(state: TimelineSelectionState, pointId: string, modifier: boolean, points: TimelinePoint[]): TimelineSelectionState;
function stepSelection(state: TimelineSelectionState, delta: -1 | 1, points: TimelinePoint[]): TimelineSelectionState;

// TimelineRail.tsx
interface TimelineRailProps {
  resolvedBase?: string;     // diffData.baseCommitish (short sha)
  resolvedTarget?: string;   // diffData.targetCommitish (short sha or '.')
  onSelectDiff: (selection: DiffSelection) => void; // App.handleRevisionChange
}
```

`App.tsx` integration (the whole change):

```tsx
import { TimelineRail } from './components/timeline/TimelineRail';
// …right after </main>, inside the `flex flex-1 overflow-hidden relative` row:
{!isMobile && (
  <TimelineRail
    resolvedBase={diffData.baseCommitish}
    resolvedTarget={diffData.targetCommitish}
    onSelectDiff={(selection) => void handleRevisionChange(selection)}
  />
)}
```

Selection mapping rules:

- **Point → selection.** A commit or snapshot uses its full sha; the live point uses `.`. The base is always explicit (`parentSha`, the previous point's sha, or the empty tree `4b825dc642cb6eb9a060e54bf8d69288fbee4904`), never `X^`. Mapping back is then a sha-prefix match.
- **Range:** sort by point age (rows lower in the rail are older), older = base, newer = target. Live can only be a target, which ordering guarantees.
- **Highlight:** computed from `diffData` (what's actually shown), not from click state. Highlight is single when `base` equals the previous point of `target` (or the parent / empty tree for the oldest commit), range when both match points, and none otherwise.
- Clicking the point that is already the single selection does nothing. `validateDiffArguments` rejects base == target, so that's never sent.

## Data Model

### Ref Layout

```
refs/difit/wip/
├── main/                                   ← worktree id of the main worktree
│   ├── 9f30cc8…(40)/                       ← base HEAD sha (current group)
│   │   ├── 0001  → commit (parent 9f30cc8, tree …)
│   │   ├── 0002
│   │   └── 0005  (0003, 0004 pruned by maxPerHead or never created)
│   └── 2996c83…(40)/                       ← stale group (HEAD moved), TTL-pruned
└── wt-feat-x/                              ← linked worktree .git/worktrees/feat-x
    └── unborn/                             ← repo had no commits
        └── 0001  → parentless commit
```

- **Worktree ids:** the main worktree is `main`; a linked worktree is `wt-<name>`, where `<name>` is its admin dir under `<commonDir>/worktrees/`. The prefix is required: git names a linked worktree `main` when its folder is called `main` (`git worktree add ../main main` from a repo on `develop`), and a shared `main/` namespace would let each checkout prune the other's snapshots as stale groups. Characters that are invalid in a ref component, plus `%` and `.`, are percent-encoded (`my wt` → `wt-my%20wt`, `v1.2` → `wt-v1%2E2`), because git < 2.30 didn't sanitise worktree names. The mapping is injective and never yields `main`. (Decided 2026-11-28.)
- `<seq>` is zero-padded to 4 digits for readable `git for-each-ref` output and parsed numerically (it can exceed 9999). The next seq is `max(seq in group) + 1`, re-read on every retry.
- Creation uses `git update-ref <ref> <sha> ""`, where the empty old value means create-only. A collision fails instead of overwriting (verified).

### Commit Message Format

```
difit wip #4: refactor the parser into two passes

Difit-Snapshot: 1
Difit-Trigger: stop
Difit-Session: 6f1c…
Difit-Skipped-Files: 2
```

- The subject is `difit wip #<seq>` plus `: <label>` when a label exists. Labels are single-line, at most 80 characters, with control characters stripped.
- `Difit-Snapshot: 1` is the format version. Commits without it are ignored when listing.
- Committer and author: `difit <difit@localhost>`. The committer date is the timestamp, with second resolution.

### Listing (one git call)

```
git for-each-ref --sort=refname \
  --format='%(refname)%00%(objectname)%00%(tree)%00%(parent)%00%(committerdate:unix)%00%(contents:subject)%00%(contents:body)%1e' \
  refs/difit/wip/<wt>/<head>/
```

Records are split on `\x1e` (bodies never contain RS) and fields on `\0`. Trailers are parsed from the body.

### Comment and Viewed-State Keys

Keys come from the resolved short shas that `/api/diff` already returns (`StorageService.getStorageKey`). Nothing changes in `StorageService`.

| Displayed pair | Storage key (`difit-storage-v1/<repoId>/…`) | Stability |
| --- | --- | --- |
| commit → commit | `<baseShort>-<targetShort>` | existing |
| HEAD → snapshot | `<headShort>-<snapShort>` | immutable sha → stable forever |
| snapshot → snapshot | `<snapAShort>-<snapBShort>` | stable forever |
| snapshot → live | `<encoded "snapShort vs Working Directory…">-WORKING` | stable while the snapshot exists |
| HEAD → live (default `difit .`) | unchanged from today | existing comments kept |

- A new snapshot never changes the key of the pair being displayed (R10.3), because the timeline never auto-moves the selection.
- Pruned snapshots leave orphaned keys; `cleanupOldData` already handles those.
- Server-side comment sessions (`commentSessions` in `server.ts`, used by `difit comment get`) follow the currently displayed pair, as they already do with the revision selector.

### Prompts for Snapshot Diffs

A comment made while viewing `#2 → #3` points at line numbers in snapshot #3, which may no longer match the files on disk. Prompts therefore name the snapshot:

```
diff 1a2b3c4..a1b2c3d (difit snapshot #2 → #3; line numbers refer to snapshot #3, not the current files)
src/parser.ts:42
  …comment…
```

- `CommentPromptDiffContext` (existing, in `commentFormatting.ts`) gains an optional `note`, appended in parentheses to the existing `diff <base>..<target>` header.
- **Client:** `snapshotPromptNote.ts` keeps a module-level map (sha → seq) that `useTimeline` fills; `getSnapshotPromptNote(base, target)` returns the note or `undefined`. The copy-prompt calls in `App.tsx` add `note: getSnapshotPromptNote(...)`.
- **Server:** `registerLocalHistory()` returns `promptContext(selection)`, built from its cached snapshot list. `/api/comments-output` (and so `difit comment get`) and the shutdown output pass it to `formatCommentsOutput(threads, context)`.
- When the target is the live tree (`.`), no note is added; line numbers match the files on disk.
- **Considered and rejected:** keying by tree sha instead of commit sha. It would carry comments across identical content, but it means changing what `/api/diff` reports for all commits upstream-wide.

### Retention Algorithm (`planPrune`)

```
input: all snapshot refs, current wt id, current HEAD, live wt ids, now, config
1. orphan worktrees:  wt ∉ liveWorktreeIds                    → delete all (reason 'orphan-worktree')
2. current group:     sort by seq; keep newest maxPerHead     → delete rest ('max-per-head')
3. stale groups (wt == current, head != currentHead):
   a. newest.createdAt < now - staleTtl                       → delete group ('stale-ttl')
   b. sort remaining by newest.createdAt desc; keep maxStaleGroups → delete rest ('max-stale-groups')
   (manual: DELETE /api/snapshots/groups/:head or `clear --stale` delete immediately, any time)
4. other live worktrees: untouched (each worktree prunes itself)
skip entirely if operationInProgress != null
```

`applyPrune` writes all `delete <ref> <oldsha>` lines to one `git update-ref --stdin`, which is all-or-nothing. Unreferenced objects stay until git's normal `gc` (`gc.pruneExpire`, 2 weeks by default).

## Git Commands

### Repository Context

```
git rev-parse --show-toplevel --absolute-git-dir --git-common-dir      # common dir may be relative → resolve
git rev-parse -q --verify HEAD^{commit}                               # empty → unborn
git symbolic-ref -q --short HEAD                                      # empty → detached
git rev-parse --git-path rebase-merge --git-path rebase-apply \
              --git-path MERGE_HEAD --git-path CHERRY_PICK_HEAD --git-path REVERT_HEAD   # then fs.exists
ls <common-dir>/worktrees/   (+ each admin dir's gitdir / locked)    # live worktree ids (prune only)
```

The worktree id is `main` when `absolute-git-dir == common dir`, else `wt-` + the encoded `basename(absolute-git-dir)` (`.git/worktrees/<name>`). A linked worktree counts as live while its admin dir exists and either its work tree is still on disk or it is locked (`git worktree lock`).

### Working Tree → Tree (`buildWorkingTree`)

```
tmp=$(mktemp -d)                                   # os.tmpdir(), removed in finally
cp "$(git rev-parse --git-path index)" "$tmp/index"   # if it exists (unborn repos may lack one)
export GIT_INDEX_FILE="$tmp/index"
git add -u                                         # tracked edits + deletions, whole tree
git ls-files -z --others --exclude-standard        # untracked, not ignored
#   → drop entries ending in '/' (nested repos), apply difit.snapshot.exclude,
#     lstat sizes, drop > maxFileSize, abort if count > maxUntrackedFiles
GIT_LITERAL_PATHSPECS=1 git add --pathspec-from-file=- --pathspec-file-nul   # stdin = filtered list
git write-tree
```

- All git calls go through `git-exec.ts`: `execFile` with argv arrays, an explicit `cwd`, and an env built from `process.env` minus `GIT_INDEX_FILE`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_PREFIX`, plus the override. This prevents env leaking in from an outer git hook.
- `GIT_LITERAL_PATHSPECS=1` stops filenames such as `*.ts` or `:(top)x` from being read as pathspec magic.
- With the copied index, intent-to-add entries (from difit's untracked prompt) and staged changes are simply brought up to working-tree content. `skip-worktree` entries (sparse checkout) are left at their indexed version.
- Minimum git version: 2.25 (`--pathspec-from-file`). `repo-context` checks it once and reports a clear error.
- If a file vanishes between `ls-files` and `add` ("pathspec did not match"), retry the whole build once.

### Snapshot Creation (`createSnapshot`)

```
ctx = resolveRepoContext(); config = readSnapshotConfig()
if hookMode && !config.enabled → skipped 'disabled'      # manual CLI / UI snapshots ignore the flag
if ctx.operationInProgress → skipped 'operation-in-progress'
{ treeSha, skippedFiles } = buildWorkingTree()
repeat up to 5 times:
  latest = last snapshot in current group                      # fresh listing each attempt
  if latest && latest.treeSha == treeSha → skipped 'unchanged'
  if !latest && ctx.headSha && treeSha == rev-parse HEAD^{tree} → skipped 'clean'
  GIT_AUTHOR_NAME=difit GIT_AUTHOR_EMAIL=difit@localhost GIT_COMMITTER_NAME=difit GIT_COMMITTER_EMAIL=difit@localhost \
    git commit-tree --no-gpg-sign [-p <headSha>] -F - <treeSha>   # message (with seq) on stdin
  git update-ref -m "difit snapshot" refs/difit/wip/<wt>/<head|unborn>/<seq> <commit> ""
  success → break;  "reference already exists" → retry;  other error → throw
exhausted → skipped 'conflict'
pruned = applyPrune(planPrune(...))                          # verified old values; conflict → skip prune this time
```

**No lock file.** Concurrency relies on git's ref transactions:

- create-only `update-ref` (old value `""`) means two creators can never both take the same seq;
- the loser re-reads the group and either dedupes (`unchanged`, because it's the same tree) or takes the next seq;
- prune deletes with verified old values, so a concurrent change aborts that prune, and the next run redoes it.

Two lock-file locations were rejected:

- `.git/`: any new file there fires the existing `.`-path watcher (spurious "reload" in `DOT`/`WORKING` mode).
- `os.tmpdir()`: Claude Code's sandbox can give hook and server processes different `TMPDIR`s, so they wouldn't share the lock.

The temp *index* can stay in `os.tmpdir()` because it is private to one process.

### Timeline Commits (`buildTimeline`)

```
baseRef = parser.getOriginDefaultBranch() ?? parser.getDefaultBranch()       # reuse existing helpers
mb      = git merge-base HEAD <baseRef>                                       # may fail → null
if mb && mb != HEAD:
  git log --first-parent --max-count=51 --format='%H%x00%h%x00%P%x00%ct%x00%s%x1e' <mb>..HEAD
  git log --first-parent --max-count=3  --format=… <mb>                       # merge-base + 2 context
  omitted = git rev-list --first-parent --count <mb>..HEAD  minus 50 (when > 50)
else:
  git log --first-parent --max-count=8 --format=… HEAD
live point: buildWorkingTree() (cached 1 s), compare to previous point's tree
```

When HEAD is unborn there are no commits; the first snapshot's previous point is the empty tree.

## Timeline UI

### ASCII Mockup: Right-Hand History Rail (chosen layout)

```
┌─ header (unchanged: diff mode, whitespace, reload, comments, viewed, [HEAD → Uncommitted ▾]) ──────────┐
├─ Files ─────────────┬─ diff ─────────────────────────────────────────┬─ History ────────── [📸] [»] ─┤
│ ▸ src/              │ src/server/parser.ts                            │ ◇  live                  now  │
│   ▸ server/         │ @@ -40,7 +40,9 @@                               │ │                              │
│     parser.ts  💬1  │  40   const a = …                               │ ○  #6 add tests          1m   │
│   ▸ client/         │  41 - parse(x)                                  │ ┃                              │
│ ▸ docs/             │  41 + parseFirst(x)                             │ ◍  #5 refactor parser    9m ◀ to   │
│                     │  42 + parseSecond(x)                            │ ┃░                             │
│                     │                                                 │ ◌░ #4 (your edits)       11m  │
│                     │                                                 │ ┃░                             │
│                     │                                                 │ ◍  #3 parse in two pass… 12m ◀ from │
│                     │                                                 │ │                              │
│                     │                                                 │ ○  #2 fix import         20m  │
│                     │                                                 │ ○  #1 first try          31m  │
│                     │                                                 │ ◉  HEAD e07 fix login…   1h   │
│                     │                                                 │ ●  9c2 add login form    2h   │
│                     │                                                 │ ◆  a1f (merge-base) …    1d   │
│                     │                                                 │ ┄  +12 older                  │
│                     │                                                 │ ───────────────────────────── │
│                     │                                                 │ ▸ previous HEAD 2996c83 (5) 🗑 │
│                     │                                                 │   "wip: login" · expires 6d   │
└─────────────────────┴─────────────────────────────────────────────────┴───────────────────────────────┘

Legend
  ◇  live working tree          ○  snapshot (hollow)        ◌  "prompt" snapshot: your manual edits (dashed)
  ●  commit (filled)            ◉  HEAD                     ◆  merge-base        ┄ +N  older commits omitted
  ◍  selected endpoint (accent ring + bold label); ┃░ tinted segment = selected range (here #3 → #5)
  Single selection: the row is ringed and the row just below gets a thin "from" outline.
  [📸] take a snapshot now     [»] collapse the rail to a 32 px strip (◇○○● dots only)

Tooltip on hover/focus (existing Tooltip component):
  ┌──────────────────────────────────────────────┐
  │ ○ #5  a1b2c3d  · stop · 14:02:31             │
  │ "refactor the parser into two passes"        │
  │ click: #4 → #5   ctrl/⌘-click: range         │
  └──────────────────────────────────────────────┘
```

### Behaviour

- **Layout:** a right-hand rail, 280 px wide by default, inside the existing `flex flex-1` row after `<main>`. It scrolls vertically on its own, independently of the diff. Rows are 28 px: the point glyph on the line, the label (truncated with an ellipsis) and the relative time. Collapsing it leaves a 32 px strip of dots that stays clickable. The open or closed state is remembered in `localStorage` (per-browser convenience, wrapped in try/catch). The rail is hidden on mobile in v1. On first render and when a new point arrives, it scrolls to the top (newest) unless the user scrolled away.
- **Stale groups:** shown below the history as collapsed `▸ previous HEAD <sha> (<n>)` sections, newest first, with the old HEAD's subject and the time left before automatic expiry. Expanding a section shows its snapshots, which are selectable like other points (diffs inside the group work; a range into the current group is allowed but includes upstream changes). 🗑 asks for confirmation, then calls `DELETE /api/snapshots/groups/:head`.
- **Accessibility:** the track is `role="listbox"` with `aria-multiselectable="true"`, and each point is a `role="option"` button with `aria-selected` and a full `aria-label`. Points use roving tabindex; Enter and Space select, and Ctrl+Enter extends.
- **Keyboard:** `<` and `>` (`useKey: true`, like the existing `[`/`]`) step the single selection to the older or newer point. These keys are free: existing shortcuts are `j k h l n p [ ] { } . c d v ? enter escape` and shift variants. They are disabled while a text input is focused, which is `react-hotkeys-hook`'s default.
- **Live updates (no auto-follow):** on `timelineChanged`, the rail refetches and redraws by itself, but the displayed diff and selection don't change. The selection is kept if its point ids still exist; otherwise the current diff stays and the highlight is cleared. New points pulse once.
- **Notices:** during a rebase or merge the rail shows "snapshots paused (rebase in progress)". When the live tree fell back (R9.2), the live point shows a ⚠ badge with the warning in its tooltip.
- **Snapshot button:** calls `POST /api/snapshots`. A skip reason shows as a small inline toast: "no changes since #6".

## Edge Cases

| Case | Behaviour |
| --- | --- |
| **No commits yet** (unborn HEAD) | Group `unborn`; `commit-tree` without `-p`; copy of index may not exist → start from empty temp index. Timeline: snapshots + live only; first snapshot's previous = empty tree. Today `difit .` itself fails on an unborn HEAD (`rev-parse HEAD` in `parseDiff`), so the UI part depends on that; the CLI works. Fixing the initial view is out of scope (noted in tasks as optional). |
| **Detached HEAD** | Group keyed by the detached sha; timeline label "detached @ abc1234"; merge-base computed from HEAD as usual. |
| **Rebase / merge / cherry-pick / revert in progress** | Snapshot creation skipped (`operation-in-progress`); prune suspended (HEAD flaps during rebase); timeline shows notice. |
| **Amend / reset / rebase finished** | HEAD changed → previous group becomes stale (kept ≤ 7 days, ≤ 2 groups, shown collapsed in the rail, deletable) → new current group starts empty; first snapshot is compared to the new HEAD. |
| **`git pull --rebase` with uncommitted work** | Same as above; the stale group keeps the turn history, visible in the rail, until the TTL or a manual delete. Diffs between two of its snapshots still show only that turn's changes. |
| **Huge untracked directory** | `ls-files --others` counted before any hashing; over `maxUntrackedFiles` → snapshot refused with top-level directory counts; live tree falls back to `git diff <base>` with a warning. Single big files (> 5 MiB) are skipped and counted in `Difit-Skipped-Files`. |
| **Untracked secrets** (e.g. un-ignored `.env`) | Would be copied into local objects. Mitigated by `difit.snapshot.exclude` (document `.env*` as a suggested default); refs are never pushed by default refspecs, but `git push --mirror` / `git bundle --all` would include them — documented. |
| **Repo open in 2 difit instances** | Snapshots are created by whichever process asks, with no lock: create-only ref updates resolve races, and dedupe makes a racing second request with the same tree `unchanged`. Both servers' watchers see the ref and broadcast. Note: different ports are different browser origins, so localStorage comments are already per-instance today. |
| **Worktrees** | Ref path includes worktree id (`main` or `wt-<name>`, so a linked worktree folder named `main` can't collide); watcher on common dir filters `refs/difit/wip/<own-wt>/`; HEAD read per worktree; prune only touches own wt + orphaned wt ids. Removing a worktree → its refs pruned as orphans by the next prune anywhere. |
| **Reftable backend** (`extensions.refStorage=reftable`) | Refs aren't files; watcher also watches `reftable/**`; fingerprint check filters noise. All other commands are backend-agnostic. |
| **Submodules** | `add -u` records changed gitlinks; dirty submodule contents aren't captured (limitation, documented). |
| **Git LFS / clean filters** | `git add` runs clean filters as usual; LFS objects land in `.git/lfs/objects`. Acceptable. |
| **`git log --all`, gitk, lazygit** | Will show snapshot commits (same as `refs/stash` today). Subject prefix `difit wip #n` makes them recognizable; `difit snapshot clear` removes them. |
| **Branch named `snapshot`** | `difit snapshot` is parsed as the subcommand (same existing caveat as `difit comment`); use `difit refs/heads/snapshot`. |

## Error Handling

- **Hook mode:** every error is caught. The run logs one line to `~/.difit/state/snapshot.log` and exits 0. The log is truncated to its last 500 lines when it exceeds 1 MB.
- **CLI mode:** git errors print `Error: <git stderr first line>` and exit 1. Skips exit 0 with a message; `--json` always prints a result object.
- **Ref races:** up to 5 create-only retries, then `skipped: conflict`. A prune transaction that fails verification is skipped and retried by the next prune.
- **Temp index:** always removed in `finally`. A crash leaves at most one `difit-*` dir in `os.tmpdir()`.
- **API:** `/api/timeline` returns 500 with `{ error }` on unexpected errors, and the client hides the bar. `POST /api/snapshots` maps skip reasons to 200 and errors to 500.
- **Watcher:** when it fails to start, the server warns once and the timeline stays static until reloaded.
- **Live tree resolver:** an exception other than `TooManyUntrackedError` falls back to the existing `git diff <base>` behaviour, logs a warning, and never fails `/api/diff`.

## Testing Strategy

### Unit Tests (pure)

1. `prune.test.ts`: `planPrune` for the per-head cap, TTL, the stale-group cap including `maxStaleGroups=0`, orphan worktrees, operation-in-progress, and never touching another live worktree.
2. `snapshot-store.test.ts` (parse part): `for-each-ref` record parsing, trailers, labels with unicode and colons, and ignoring commits without `Difit-Snapshot`.
3. `config.test.ts`: duration and size parsing (`7d`, `24h`, `30m`, `0`, `5m`, `512k`) and defaults.
4. `hook-input.test.ts`: stdin JSON mapping, missing fields, label truncation, the label-state file bound.
5. `timelineSelection.test.ts`: clicks, modifier clicks, the anchor rules, highlight from the displayed diff (single, range, none), the oldest-commit base, empty tree, unborn, `stepSelection` at the ends.

### Integration Tests (real temp repos via `test-repo.ts`)

1. **Isolation:** a snapshot leaves `.git/index` bytes, `stash list`, heads, tags and `status --porcelain=v2` identical. Cover staged changes, intent-to-add entries, deletions and renames.
2. **Content:** untracked files included, ignored files excluded, `exclude` config, oversize files skipped and counted, nested repo skipped, too-many-untracked refused.
3. **Dedupe:** `unchanged` and `clean`.
4. **Hostile config:** `commit.gpgSign=true` with `gpg.program=false`, no `user.name`, `user.useConfigOnly=true`.
5. **Unborn HEAD**, detached HEAD, a rebase in progress (simulated by creating `rebase-merge/`).
6. **Worktrees:** two worktrees on the same HEAD keep separate groups; removing a worktree leads to orphan pruning.
7. **Concurrency:** two `createSnapshot` calls in parallel give one `created` and one `unchanged`, with no lost refs.
8. **Live tree:** `parseDiff({base: snap, target: '.'})` doesn't show an untracked file that is in the snapshot as deleted; `HEAD → .` shows a new untracked file as added. Also cover the fallback when over the limit.
9. **Routes** (supertest-style with `express` + `fetch` on an ephemeral port, as existing server tests do): `/api/timeline` shape, `POST /api/snapshots`, and 400 in stdin mode.
10. **Watcher:** an external `createSnapshot` causes a `timelineChanged` broadcast with a fake `FileWatcherService`; an unrelated `git fetch`-style `packed-refs` touch causes no broadcast.
11. **CLI:** `difit snapshot --json`, `list`, `clear --yes`; `--hook` with a `UserPromptSubmit` payload, then `Stop`, gives two snapshots, the label is inherited, stdout is empty and the exit status is 0 even outside a repo.

### Component Tests (Testing Library, happy-dom)

1. `TimelineTrack`: renders the point kinds, hollow snapshots, `aria-selected`, the range tint, the "+N" marker, the dimmed live point.
2. `TimelineRail`: click calls `onSelectDiff` with explicit shas; Ctrl/Cmd+click builds a range; a 404 response renders nothing; a `timelineChanged` message triggers a refetch (mock `EventSource`) without changing the selection; collapse state persists; a stale group's delete button calls the DELETE route after confirmation.
4. `commentFormatting`: the `note` is appended to the header; no note → output unchanged (existing tests stay green).
3. `staticApiBridge`: `/api/timeline` returns 404.

### Manual Verification

Run `difit .` in a scratch repo with the hooks installed. Do three Claude turns with one manual edit in between, and check:

- the points are #1 stop, #2 prompt (manual), #3 stop;
- clicking each point shows the expected diff;
- a range #1→#3 works;
- a comment on #1→#2 survives a restart;
- after a commit, the timeline shows the new HEAD with no snapshots;
- `pnpm build:site` and the site still work.

**Verified 2026-11-28 (task 16.2)** with the built CLI in a scratch repo (`main` with 2 commits, `feature` with 1), driven by headless Chromium through Playwright. The hook runs were `difit snapshot --hook` with `UserPromptSubmit` / `Stop` payloads on stdin (the code path the real hooks use, already checked with real Claude turns in 6.3):

- Points: `#1 stop "add a greeting function"`, `#2 prompt` shown as "(your edits)" with a dashed glyph, `#3 stop`, `#4 stop`. The third `UserPromptSubmit` was skipped as `unchanged`.
- Initial `difit .` view: highlighted as the range HEAD → live (both endpoints ringed, the snapshots between tinted).
- Clicking each point showed the expected diff: #1 = `feature.ts` + the untracked `notes.md`, #2 = only the manual edit, #3 = the new test file, #4 = the rename. Live against #4 was empty and the live point was dimmed ("no changes").
- Range #3 then Ctrl+click #1 showed #1 → #3. `<` / `>` stepped the single selection.
- Tooltip: `#3 · 88b5776 · end of a Claude turn · <date>`, the label, and `click: #2 → #3 · ctrl/⌘-click: range`.
- A comment made on #1 → #2 was still there after a server restart on the same port.
- A `difit snapshot` run from the terminal while the page was open added the point within about a second, with no reload and no change to the displayed diff.
- After `git commit`, the rail showed the new HEAD with no snapshots, and the old group as "previous HEAD 0636f6b (5)" with its subject and "expires in 6d". The diff that was being shown (#1 → #2) stayed highlighted inside the stale group, and clicking a stale snapshot showed it against its old HEAD.
- 📸 with nothing changed showed "No changes since #4".
- Existing UI: the revision menu still opens and lists commits; the file-tree resize handle still drags (468 → 548 px); collapsing the rail leaves a 32 px strip of dots.
- 15.3: 74 rows (current group capped at 50 snapshots, 16 commits, 2 expanded stale groups): the rail scrolls on its own (1908 px of content in 813 px), the page itself doesn't scroll, and long labels are truncated. At 390 px wide the rail isn't rendered.
- Static site (`pnpm build:site`, served under `/difit/`): `/` and `/preview/` load with no rail and no page errors.
- Adjustment made: the revision menu printed the full 40-character shas the rail sends. `DiffQuickMenu` now falls back to the server's resolved short sha for a full sha it doesn't list (one line).

## Decisions (answered 2026-11-28)

1. **Placement:** right-hand history rail. The layout is files | diff | history (the side-rail alternative with history and diff swapped).
2. **Stale groups:** not hidden. They show as collapsed sections under the history, with a delete button for manual cleanup, plus `difit snapshot clear --stale`. Automatic expiry still applies.
3. **Auto-follow:** no. The rail refreshes by itself; the displayed diff doesn't move.
4. **Comments on past snapshots:** yes. Prompts name the snapshot and say that line numbers refer to it (see "Prompts for Snapshot Diffs").
5. **Caps:** `staleTtl` is 7 days. The others stay: 50 per HEAD, 2 stale groups, 5000 untracked files, 5 MiB per file.
6. **Untracked-files prompt:** removed in `difit .` mode. New files show up through the live tree without changing your git index. The prompt stays for `difit working`.
7. **Which repositories:** opt-in. `difit.snapshot.enabled` is off by default; `difit snapshot enable` turns automatic (hook) snapshots on for one repository. Manual `difit snapshot` and the 📸 button work anywhere. The history rail (commits + live) shows in every repository, with snapshots only where they exist.
8. **Snapshot names:** the first line of the prompt you sent Claude for that turn (`#5 refactor the parser into two passes`). Manual edits between turns show as `#4 (your edits)`.

No open questions remain.
