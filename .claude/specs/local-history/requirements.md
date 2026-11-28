# Requirements Document

## Overview

This feature adds a local history of uncommitted states to difit (fork-only). When Claude Code edits a repository, nothing is committed between turns, so the only visible diff is "HEAD vs working tree". This feature records **snapshots** of the full working tree (tracked + untracked, respecting `.gitignore`) as private git commits under `refs/difit/wip/...`, taken once per Claude turn through Claude Code hooks, on demand from the CLI, or from the web UI. It never touches the user's index, stash, branches or HEAD.

A second part replaces day-to-day use of the revision dropdown with a **clickable timeline**, shown as a vertical **history rail on the right of the diff** (layout: files | diff | history). Newest is at the top: the "live working tree" point, then the snapshots for the current HEAD (hollow points), then commits on the current branch since the merge-base with the default branch. Clicking a point shows that point against the previous one; Ctrl/Cmd+clicking a second point shows the diff between the two. The timeline updates live over the existing `/api/watch` SSE channel. The existing selector stays available for branches, staged and working modes.

Terminology used throughout:

- **Snapshot**: a commit object created by difit whose tree is the working tree at a moment in time and whose parent is the HEAD at that moment (no parent when HEAD is unborn).
- **Group**: all snapshots that share the same worktree and base HEAD.
- **Current group**: the group for the current worktree and current HEAD.
- **Stale group**: any other group in the current worktree (HEAD has moved since).
- **Live point**: the working tree as it is now. It is computed on demand and never stored.
- **Point**: a commit, a snapshot or the live point on the timeline.

## Requirements

### Requirement 1 — Snapshot content and isolation

**User Story:** As a developer reviewing Claude's edits, I want a snapshot to capture exactly what is in my working tree, so that I can later diff any two moments without having committed anything.

#### Acceptance Criteria

1. When a snapshot is taken, the system must record every tracked file at its working-tree content, including modifications and deletions, whether or not they are staged.
2. When a snapshot is taken, the system must include untracked files that are not ignored by `.gitignore`, `.git/info/exclude` or `core.excludesFile`.
3. The system must not modify the real index file, the stash, any branch, any tag, HEAD, or any working-tree file. The bytes of `.git/index`, the output of `git stash list`, `git for-each-ref refs/heads refs/tags refs/stash` and `git status --porcelain=v2` must be identical before and after a snapshot.
4. When a snapshot is taken, the system must create a regular commit object that the existing diff pipeline (`GitDiffParser.parseDiff`) accepts as a base or target with no special-casing.
5. If the user has configured `commit.gpgSign`, commit hooks, or no `user.name`/`user.email`, snapshot creation must still succeed without prompting and without running hooks.
6. When the user configures exclusion pathspecs (`difit.snapshot.exclude`), the system must leave matching untracked files out of snapshots.

### Requirement 2 — Snapshot storage and metadata

**User Story:** As a developer, I want snapshots to survive a difit restart and carry a timestamp and label, so that I can come back to them later and tell them apart.

#### Acceptance Criteria

1. When a snapshot is created, the system must store it under a private ref `refs/difit/wip/<worktree-id>/<head-sha|unborn>/<seq>` so that git garbage collection keeps it.
2. When a snapshot is created, the system must store its creation time, an optional label, its trigger (`stop`, `prompt`, `cli`, `ui`) and, when known, the Claude session id. All of this lives in the commit object itself, with no side files.
3. When the working-tree tree is identical to the tree of the latest snapshot in the current group, the system must skip creation and report `unchanged`.
4. When the current group is empty and the working-tree tree equals `HEAD^{tree}`, the system must skip creation and report `clean`.
5. Sequence numbers within a group must increase strictly and must never be reused or renumbered, even after pruning.
6. When difit restarts, the system must list existing snapshots from refs alone.

### Requirement 3 — `difit snapshot` CLI

**User Story:** As a developer, I want a `difit snapshot` command, so that I can take a snapshot by hand or from a script whether or not a difit server is running.

#### Acceptance Criteria

1. When the user runs `difit snapshot [--label <text>]` inside a git work tree, the system must create a snapshot (or skip it per Requirement 2) and print a one-line summary.
2. When `--json` is passed, the system must print a single JSON object `{ status, reason?, snapshot? }`.
3. The command must work identically whether or not a difit server is running. Running servers must pick up the new snapshot through git itself (Requirement 13).
4. When the user runs `difit snapshot list`, the system must print the current group's snapshots (seq, short sha, time, trigger, label). With `--all`, it must print every group in the current worktree.
5. When the user runs `difit snapshot clear`, the system must delete all snapshot refs for the current worktree after confirmation (`--yes` skips the prompt). With `--stale`, it must delete only the stale groups.
6. When the user runs `difit snapshot prune`, the system must apply the retention policy of Requirement 5 immediately.
7. When run outside a git work tree, the command must exit with a clear error, except in hook mode (Requirement 4.3).
8. When the user runs `difit snapshot enable` or `difit snapshot disable`, the system must set or unset `difit.snapshot.enabled` in the repository's local git config and print the new state. `difit snapshot list` must show whether automatic snapshots are enabled.

### Requirement 4 — Claude Code hook integration

**User Story:** As a developer using Claude Code, I want one snapshot per Claude turn without thinking about it, so that the timeline shows each turn's changes separately.

#### Acceptance Criteria

1. When `difit snapshot --hook` is run from a Claude Code `Stop` hook, the system must take a snapshot with trigger `stop`.
2. When `difit snapshot --hook` is run from a `UserPromptSubmit` hook, the system must take a snapshot with trigger `prompt`, so that edits the user made by hand between two Claude turns appear as their own step.
3. In hook mode, the system must always exit with status 0, write nothing to stdout, and send diagnostics to a log file. A difit failure must never block Claude or inject text into Claude's context.
4. In hook mode, the system must read the hook JSON from stdin and use its `cwd` to locate the repository. When `cwd` is not inside a git work tree, it must do nothing.
5. When the `UserPromptSubmit` payload contains a prompt, the system must use its first line (truncated to 80 characters) as the label of the following `Stop` snapshot of the same session. The `prompt` snapshot itself holds the edits made by hand before that prompt, so it has no label (the UI shows it as "(your edits)").
6. Automatic snapshots are opt-in per repository. Unless `git config difit.snapshot.enabled` is `true` in that repository (it is off by default), hook mode must do nothing there. Manual snapshots (`difit snapshot` without `--hook`, the UI button) must work in any repository.
7. Hook mode must finish well within the hook timeout. When it can't create its ref after 5 conflict retries, it must give up silently.

### Requirement 5 — Retention and cleanup

**User Story:** As a developer, I want snapshots cleaned up automatically once I commit, so that my repository does not accumulate stale history, without losing history when HEAD only moves temporarily.

#### Acceptance Criteria

1. When the current group exceeds `difit.snapshot.maxPerHead` (default 50), the system must delete its oldest snapshots down to the cap.
2. When a stale group's newest snapshot is older than `difit.snapshot.staleTtl` (default 7 days), the system must delete that group.
3. When more than `difit.snapshot.maxStaleGroups` (default 2) stale groups exist, the system must delete the oldest stale groups down to the cap. A value of 0 deletes stale groups as soon as HEAD moves, which is the "delete on commit" behaviour.
4. When snapshot refs exist for a worktree id that no longer appears in `git worktree list`, the system must delete them.
5. While a rebase, merge, cherry-pick or revert is in progress, the system must not prune anything.
6. Pruning must run after every snapshot creation, at server start, and on `difit snapshot prune`. All deletions in one prune must be atomic (one `git update-ref --stdin` transaction).
7. When the user deletes a stale group from the history rail, or runs `difit snapshot clear --stale`, the system must delete that group's refs (or all stale groups' refs) at once.

### Requirement 6 — Safety limits for large working trees

**User Story:** As a developer, I want snapshots to refuse to copy a huge untracked directory into git, so that a forgotten `node_modules` or dataset doesn't bloat `.git/objects`.

#### Acceptance Criteria

1. When the number of untracked, non-ignored files exceeds `difit.snapshot.maxUntrackedFiles` (default 5000), the system must not create the snapshot and must report `too-many-untracked` with the count and the largest top-level directories.
2. When an untracked file is larger than `difit.snapshot.maxFileSize` (default 5 MiB), the system must leave it out of the snapshot and record how many files were left out.
3. When the snapshot CLI reports skipped files or an aborted snapshot, it must suggest adding the paths to `.gitignore` or `difit.snapshot.exclude`.
4. Untracked nested git repositories must be left out, not recorded as gitlinks.

### Requirement 7 — Repository edge cases

**User Story:** As a developer, I want snapshots and the timeline to behave predictably in unusual repository states.

#### Acceptance Criteria

1. When HEAD is unborn (no commits yet), the system must create parentless snapshots in the `unborn` group, and the timeline must show only snapshots and the live point.
2. When HEAD is detached, the system must group snapshots by the detached commit sha exactly as for a branch.
3. While a rebase, merge, cherry-pick or revert is in progress, the system must skip snapshot creation and report `operation-in-progress`. The timeline must show a notice.
4. When HEAD changes through amend, rebase, reset or checkout, the previous group must become stale (kept per Requirement 5) and the timeline must switch to the new current group.
5. When the repository has several worktrees, each worktree must have its own groups and timeline, even when two worktrees share the same HEAD.
6. When several processes (2 difit servers, a hook and the CLI) create snapshots of the same worktree concurrently, the system must not overwrite or lose a snapshot or record two consecutive snapshots with the same tree, and every running timeline must reflect the result.

### Requirement 8 — Timeline API

**User Story:** As the web client, I need one endpoint that describes the timeline, so that I can render it without stitching several existing endpoints together.

#### Acceptance Criteria

1. When the client requests `GET /api/timeline`, the system must return the ordered points (oldest to newest): branch commits since the merge-base with the default branch, the merge-base, up to 2 earlier context commits, the current group's snapshots, and the live point.
2. When HEAD is on the default branch or has no merge-base, the system must return the last 8 first-parent commits instead.
3. When more than 50 commits exist since the merge-base, the system must return the newest 50 and the count of omitted commits.
4. Each point must carry enough data to render it and to build its diff selection: sha, parent sha for commits, label, trigger and time for snapshots, and dirty/same-as-previous for the live point.
5. When the client sends `POST /api/snapshots` with an optional `{ label }`, the system must create a snapshot with trigger `ui` and return the same result shape as `difit snapshot --json`.
6. In stdin or `--pr` mode, both endpoints must return 400, as `/api/revisions` does.

### Requirement 9 — Live point diff semantics

**User Story:** As a developer, I want "snapshot → live" and "HEAD → live" diffs to treat untracked files the same way snapshots do, so that a new file Claude created doesn't show as deleted or vanish.

#### Acceptance Criteria

1. When the target is the live working tree (`.`), the system must diff the base against a tree built from the current working tree with the same rules as a snapshot (Requirement 1, Requirement 6). It must not use `git diff <base>`, which reports untracked files present in the base as deleted.
2. When the untracked-file limit is exceeded for the live tree, the system must fall back to the current `git diff <base>` behaviour and the timeline must show a warning on the live point.
3. The `staged` and `working` targets must keep their current behaviour.
4. When the server starts in `.` mode, the system must skip the startup prompt "include untracked files?" and its `git add --intent-to-add` on the real index, because untracked files are shown anyway.

### Requirement 10 — Comment and viewed-state scoping

**User Story:** As a developer, I want comments and "viewed" marks on a snapshot diff to stay attached to exactly that pair of points, so that they survive restarts and don't leak into other diffs.

#### Acceptance Criteria

1. When a diff between two commits or snapshots is shown, comments and viewed state must be keyed by the resolved short shas of both, and must reappear when the same pair is selected again, including after a server restart.
2. When a diff from a point to the live working tree is shown, comments must be keyed by the base point and `WORKING`, as today for `difit .`. The default "HEAD → live" view must keep its existing key, so existing comments are preserved.
3. When a new snapshot is created, the comments on the currently displayed pair must not move or disappear.
4. When snapshots are pruned, the system must not need to touch browser storage. Orphaned entries age out through the existing cleanup.
5. When comments on a diff whose target is a snapshot are turned into a prompt ("copy" in the UI, `difit comment get`), the prompt must name the snapshot (for example `difit snapshot #3 a1b2c3d`) and say that line numbers refer to that snapshot, not to the current files.

### Requirement 11 — Timeline display

**User Story:** As a developer, I want to see commits and snapshots as one vertical line of points next to the diff, so that I can understand the sequence of states at a glance.

#### Acceptance Criteria

1. The history rail must sit on the right of the diff area (files | diff | history), with the newest point at the top. It must draw commits as filled points, snapshots as hollow points, and the live point with a distinct shape at the top of the line.
2. The merge-base and HEAD commits must be visually identifiable, and omitted older commits must show as a trailing "+N older" marker at the bottom.
3. Each row must show the point's label (snapshot label or commit subject, truncated) and relative time. Hovering or focusing a row must show a tooltip with the short sha, full label, trigger and absolute time.
4. When the live point is identical to the previous point, it must be drawn dimmed.
5. When the rail overflows vertically, it must scroll independently of the diff and show the newest points on first render.
6. When `/api/timeline` is unavailable (static site, stdin mode, error), the timeline must not render, and the rest of the UI must be unchanged.
7. Stale groups (previous HEADs) must appear below the current history as collapsed sections, labelled with the old HEAD's short sha and subject and the number of snapshots. Each section must have a delete button that asks for confirmation. Points in an expanded section must be selectable like any other.
8. The rail must be collapsible to a narrow strip, and its open or closed state must be remembered per browser. On mobile it must be hidden in this version.

### Requirement 12 — Timeline selection

**User Story:** As a developer, I want to click points to choose what to diff, so that I can review a single turn or a span of turns quickly.

#### Acceptance Criteria

1. When the user clicks a point, the system must show that point against the previous (older, lower) point. For the oldest commit shown, the previous point is its first parent, or the empty tree for a root commit. For the first snapshot, it is HEAD. For the live point, it is the latest snapshot or HEAD.
2. When the user Ctrl/Cmd+clicks a second point, the system must show the diff between the two, with the older point as base and the newer as target. At most 2 points can be selected.
3. When the user Ctrl/Cmd+clicks while 2 points are selected, the system must keep the anchor (the last plainly clicked point) and replace the other endpoint. Ctrl/Cmd+clicking the anchor must return to single selection.
4. Selected points must be clearly highlighted. In a range, both endpoints must be emphasized and the segment between them tinted.
5. The highlight must be derived from the diff actually displayed. When the displayed diff was chosen through the existing selector and doesn't map to timeline points, the timeline must show no selection.
6. When the server was started with `difit .`, the initial selection must be "HEAD → live".
7. When the user presses `<` or `>`, the system must move a single selection to the previous or next point. `<`/`>` must not conflict with existing shortcuts.

### Requirement 13 — Live updates

**User Story:** As a developer, I want the timeline to update by itself when a snapshot is taken or HEAD moves, so that I never have to reload the page.

#### Acceptance Criteria

1. When a snapshot ref is created or deleted, or HEAD changes, for the current worktree, the server must broadcast a `timelineChanged` event on `/api/watch` within about 1 second. This must hold even when the snapshot was created by another process.
2. When the client receives `timelineChanged`, it must refetch `/api/timeline` and keep the current selection if its points still exist.
3. A new snapshot must not change the displayed diff or the selection by itself (no auto-follow). The rail itself must refresh and show the new point.
4. Snapshot creation must not trigger the existing "reload" notification (no files are written inside the work tree or inside the watched parts of `.git`).

### Requirement 14 — Coexistence with existing features

**User Story:** As a developer, I want the existing selector, static site and stdin modes to keep working, so that the fork stays a superset of upstream.

#### Acceptance Criteria

1. The existing `DiffQuickMenu` and `RevisionDetailModal` must stay reachable and functional for branches, staged and working selections.
2. `/api/revisions` and its response type must remain unchanged.
3. The static site build (`pnpm build:site`, `src/site/utils/staticApiBridge.ts`) must keep working, and `/api/timeline` must return 404 there.
4. Stdin and `--pr` modes must not show the timeline or start the snapshot watcher.

### Requirement 15 — Fork hygiene and quality gates

**User Story:** As the fork maintainer, I want the feature isolated in new files, so that merging upstream stays easy.

#### Acceptance Criteria

1. New logic must live in new files under `src/server/local-history/`, `src/cli/snapshot.ts`, `src/cli/hook-input.ts`, `src/client/components/timeline/` and `src/types/localHistory.ts`.
2. Edits to existing files must be limited to wiring: about 7 lines in `server.ts`, about 5 lines in `App.tsx`, 1–3 lines in `cli/index.ts`, and small additions to `git-diff.ts`, `types/watch.ts`, `commentFormatting.ts` and `staticApiBridge.ts`.
3. Every new module must have co-located `*.test.ts(x)` tests, and git-level behaviour must be tested against real temporary repositories.
4. `pnpm check`, `pnpm format`, `pnpm test`, `pnpm build` and `pnpm build:site` must pass.
