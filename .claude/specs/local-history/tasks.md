# Implementation Plan

Fork-only work (no upstream PRs), on branch `feat/local-history`. Each session: do the next 2–4 unchecked tasks, tick them, run `pnpm check && pnpm test` (plus `pnpm build` at the end of each phase), and commit using Conventional Commit prefixes, e.g. `feat(local-history): …`. Keep new logic in new files and keep edits to existing files to wiring only (Requirement 15).

## Phase 1 — Snapshot core and CLI

- [x] 1. Git plumbing foundations
  - [x] 1.1 Create `src/server/local-history/git-exec.ts`
    - `runGit(args, { cwd, env?, input? })` built on `execFile`: argv arrays only, explicit `cwd`, stdin input, trimmed stdout, typed `GitError` carrying stderr
    - Env sanitising: drop inherited `GIT_INDEX_FILE`, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_PREFIX` before applying overrides
    - Tests: env sanitising, error propagation
    - _Requirements: 1.3, 1.5_

  - [x] 1.2 Create the test helper `src/server/local-history/test-repo.ts`
    - `createTestRepo({ commits?, unborn? })` in a temp dir with an isolated config (`GIT_CONFIG_GLOBAL=/dev/null`, local user), `addWorktree()`, `writeFiles()`, `cleanup()`
    - Imported only by tests. `tsconfig.cli.json` already compiles `*.test.ts` into `dist/`, so it's harmless there; confirm `pnpm knip` doesn't flag it as unused
    - _Requirements: 15.3_

  - [x] 1.3 Create `repo-context.ts`
    - Resolve toplevel, absolute gitdir, common dir, worktree id (`main`, or `wt-` + the encoded `.git/worktrees/<name>` basename), HEAD sha or unborn, branch or detached, the in-progress operation, and the minimum git version (2.25)
    - Tests: normal, unborn, detached, linked worktree, simulated `rebase-merge/` and `MERGE_HEAD`, outside a repo → `null`
    - _Requirements: 7.1, 7.2, 7.3, 7.5_

  - [x] 1.4 Create `config.ts`
    - Read `difit.snapshot.*` via `git config --get` / `--get-all`, with defaults; parse durations (`7d`, `24h`, `30m`, `0`) and sizes (`5m`, `512k`)
    - Tests: defaults, parsing, invalid values fall back to defaults with a warning
    - _Requirements: 1.6, 4.6, 5.1, 5.2, 5.3, 6.1, 6.2_

- [x] 2. Working tree → tree
  - [x] 2.1 Create `working-tree.ts`: `buildWorkingTree()`
    - Temp dir in `os.tmpdir()`; copy the real index when present; `add -u`; `ls-files -z --others --exclude-standard`; filter (nested repos, `exclude`, `maxFileSize`); `add --pathspec-from-file` with `GIT_LITERAL_PATHSPECS=1`; `write-tree`; remove the temp dir in `finally`
    - Throw `TooManyUntrackedError` carrying the count and the top-level directory breakdown
    - Retry once on "pathspec did not match"
    - _Requirements: 1.1, 1.2, 1.6, 6.1, 6.2, 6.4_

  - [x] 2.2 Isolation and content tests for `buildWorkingTree()`
    - Real `.git/index` bytes, `stash list`, heads/tags and `status --porcelain=v2` unchanged. Cover staged changes, intent-to-add entries, deletions, ignored files, untracked files, an oversize file, a nested repo, a filename containing `*`, and the too-many-untracked case
    - _Requirements: 1.1, 1.2, 1.3, 6.1, 6.2, 6.4_

- [x] 3. Snapshot store
  - [x] 3.1 Create `src/types/localHistory.ts` with `SnapshotInfo`, `SnapshotTrigger`, `SnapshotSkipReason` and `SnapshotResult` (timeline types come in 8.1)
    - _Requirements: 2.2_

  - [x] 3.2 Create the read side of `snapshot-store.ts`
    - Ref path helpers (`refs/difit/wip/<wt>/<head|unborn>/<seq>`, 4-digit padding, numeric parse)
    - Commit message format and trailer parsing; `listSnapshots(scope)` with a single `for-each-ref` call
    - Tests: parsing (unicode and colons in labels, missing trailers, commits without `Difit-Snapshot` ignored)
    - _Requirements: 2.1, 2.2, 2.5, 2.6_

  - [x] 3.3 Create the write side of `snapshot-store.ts`: `createSnapshot()`
    - Dedupe (`unchanged`, `clean`), env identity, `commit-tree --no-gpg-sign [-p]`, create-only `update-ref`, retry loop (5), skip on an in-progress operation, and `disabled` in hook mode only (the `enabled` flag defaults to false)
    - Tests: create and dedupe, unborn (no parent), detached, `commit.gpgSign=true` + `gpg.program=false`, no user identity / `user.useConfigOnly`, 2 parallel calls giving one `created` and one `unchanged` with no lost ref, seq never reused
    - _Requirements: 1.4, 1.5, 2.1, 2.3, 2.4, 2.5, 7.1, 7.2, 7.3, 7.6_

- [x] 4. Retention
  - [x] 4.1 Create `prune.ts`: `planPrune()` as a pure function
    - Rules in this order: orphan worktrees, per-head cap, stale TTL, stale-group cap (including `0`); skip everything during an in-progress operation; never touch other live worktrees
    - Table-driven unit tests for each rule and for combinations
    - _Requirements: 5.1, 5.2, 5.3, 5.4, 5.5_

  - [x] 4.2 Create `applyPrune()` and hook it into `createSnapshot()`
    - One `update-ref --stdin` transaction with verified old values; on a verification failure, skip and log
    - Tests: atomicity (one bad old value means nothing is deleted), HEAD moved → stale group kept, then pruned with `maxStaleGroups=0`; a removed worktree's refs are pruned as orphans
    - _Requirements: 5.3, 5.4, 5.6, 7.4, 7.5_

- [x] 5. CLI command
  - [x] 5.1 Create `src/cli/snapshot.ts`: `difit snapshot [--label] [--json] [--quiet]`, and add `.addCommand(createSnapshotCommand())` to `src/cli/index.ts`
    - Human output lines from the design; suggestions for `too-many-untracked` and skipped files; error outside a repo
    - Tests in `snapshot.test.ts` (run against a temp repo through the command action)
    - _Requirements: 3.1, 3.2, 3.3, 3.7, 6.3_

  - [x] 5.2 Add the `list [--all] [--json]`, `prune [--json]` and `clear [--yes]` subcommands
    - `clear [--stale]` prompts with the existing `promptUser` helper unless `--yes` is passed
    - `enable` / `disable` set or unset `difit.snapshot.enabled` in the local git config; `list` prints whether automatic snapshots are on
    - Tests for each subcommand
    - _Requirements: 3.4, 3.5, 3.6, 3.8_

## Phase 2 — Claude Code hooks

- [x] 6. Hook mode
  - [x] 6.1 Create `src/cli/hook-input.ts`
    - Parse the hook stdin JSON (`hook_event_name`, `session_id`, `cwd`, `prompt`) and map the event to a trigger (`UserPromptSubmit` → `prompt`, `Stop` → `stop`, otherwise `cli`); tolerate a missing or invalid payload
    - Label state file `~/.difit/state/labels.json` (honour `DIFIT_CONFIG_DIR`, at most 50 sessions); label = first prompt line, ≤ 80 characters, control characters stripped
    - Unit tests
    - _Requirements: 4.4, 4.5_

  - [x] 6.2 Add the `--hook` flag to `difit snapshot`
    - Resolve the repo from the payload `cwd`; nothing on stdout; always exit 0; append one line to `~/.difit/state/snapshot.log` (cap at 1 MB, keep the last 500 lines); no-op outside a repo or when disabled
    - Tests: `UserPromptSubmit` then `Stop` → two snapshots with the inherited label, empty stdout, exit 0 outside a repo and on a forced git error
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.6, 4.7_

  - [x] 6.3 Hook setup and manual verification
    - `pnpm build && pnpm link --global` (or the absolute `node …/dist/cli/index.js` path); run `difit snapshot enable` in the target project; add the hook block from the design to that project's `.claude/settings.local.json`
    - Check that a second, non-enabled repo gets no automatic snapshots
    - Run 3 Claude turns with one manual edit in between, then `difit snapshot list` and `git log --oneline refs/difit/wip/…` and check the result is #1 stop, #2 prompt, #3 stop
    - Write the outcome and any adjusted defaults back into `design.md`
    - _Requirements: 4.1, 4.2, 4.5_

## Phase 3 — Server API

- [x] 7. Live tree diff semantics
  - [x] 7.1 Add `setLiveTreeResolver()` to `GitDiffParser` (`git-diff.ts`, about 8 lines) and use it in the `.` branch
    - Tests in `git-diff.test.ts`: with a resolver, `snapshot → .` doesn't show a snapshotted untracked file as deleted and `HEAD → .` shows a new untracked file as added; when the resolver returns `null`, today's behaviour is unchanged
    - _Requirements: 9.1, 9.2, 9.3_

  - [x] 7.2 Create the live tree provider in `local-history/live-tree.ts`
    - Wrap `buildWorkingTree()`: return `null` and record a warning on `TooManyUntrackedError` or on any other error; memoise for 1 s; invalidate on file-watch events
    - Tests: fallback and warning, memoisation
    - _Requirements: 9.1, 9.2_

  - [x] 7.3 Skip the untracked-files prompt and `git add -N` when the target is `.` (`cli/index.ts`, 1–2 lines), with a test in `index.test.ts`
    - _Requirements: 9.4_

- [x] 8. Timeline data
  - [x] 8.1 Add the timeline types to `src/types/localHistory.ts`, and `TimelineChangedWatchEvent` to the `WatchEvent` union in `src/types/watch.ts`
    - Check that `useFileWatch` ignores the unknown event type (add a test if it isn't already covered)
    - _Requirements: 8.4, 13.1_

  - [x] 8.2 Create `timeline.ts`: `buildTimeline()`
    - Base ref through the existing `getOriginDefaultBranch` / `getDefaultBranch`; merge-base; branch commits (≤ 50, with `omittedCommits`); merge-base plus 2 context commits; fallback to the last 8 commits; current group snapshots; live point (`sameAsPrevious`, `untrackedIncluded`, `warning`); HEAD info; `operationInProgress`; `staleGroups` (old HEAD subject, snapshots, `expiresAt`)
    - Tests: feature branch, HEAD on the default branch, no default branch, more than 50 commits, unborn, detached, root commit `parentSha: null`
    - _Requirements: 7.1, 7.2, 8.1, 8.2, 8.3, 8.4_

- [x] 9. Routes and wiring
  - [x] 9.1 Create `routes.ts`: `registerLocalHistory()` with `GET /api/timeline`, `POST /api/snapshots` (trigger `ui`), `DELETE /api/snapshots/groups/:head` (409 for the current group), and 400s when disabled
    - Tests on an ephemeral express app: response shape, created (201) vs skipped (200), stale-group delete, 409, 400 when disabled
    - _Requirements: 5.7, 8.1, 8.5, 8.6_

  - [x] 9.2 Wire it into `server.ts` (about 5 lines): register, `start()` after listen (prune at startup + live tree resolver), `enabled: !options.stdinDiff`
    - Smoke test: start the server on a temp repo and fetch `/api/timeline`; in stdin mode it returns 400
    - _Requirements: 5.6, 8.6, 14.2, 14.4, 15.2_

  - [x] 9.3 Snapshot note in server-side prompts
    - Add an optional `note` to `CommentPromptDiffContext` and an optional `context` parameter to `formatCommentsOutput` (`commentFormatting.ts`); add `promptContext(selection)` to `registerLocalHistory`; pass it in `/api/comments-output` and `outputFinalComments` (`server.ts`)
    - Tests: header with the note for a snapshot target; unchanged output otherwise
    - _Requirements: 10.5_

- [x] 10. Live updates
  - [x] 10.1 Create `snapshot-watcher.ts`
    - `@parcel/watcher` on the common dir with the design's ignore and filter rules; 250 ms debounce; fingerprint check; broadcast `timelineChanged` through `fileWatcher.broadcast()`; invalidate the diff cache when HEAD changes; degrade gracefully if the watcher can't start
    - Tests: an external `createSnapshot` leads to one broadcast; an unrelated `packed-refs` touch leads to none; a linked worktree ignores the main worktree's snapshots
    - _Requirements: 7.5, 7.6, 13.1, 13.4_

  - [x] 10.2 Check that snapshot creation triggers no `reload` event from the existing `FileWatcherService` in `DOT` mode (integration test with a fake SSE client)
    - _Requirements: 13.4_

- [x] 11. Static site
  - [x] 11.1 Make `/api/timeline` return 404 in `staticApiBridge.ts`, with a test; run `pnpm build:site`
    - _Requirements: 11.6, 14.3_

## Phase 4 — Timeline UI

- [x] 12. Selection logic
  - [x] 12.1 Create `src/client/components/timeline/timelineSelection.ts` with `previousSelectionBase`, `selectionForState`, `applyClick` and `stepSelection`
    - Explicit-sha bases (parent sha, previous point, or the empty tree); range ordering; anchor rules; max 2 points
    - Table-driven tests
    - _Requirements: 12.1, 12.2, 12.3, 12.7_

  - [x] 12.2 Add `stateFromDisplayedDiff` (highlight derived from the diff actually displayed, by short sha prefix match; `.` → live)
    - Tests: single, range, the oldest-commit base, the empty tree, a non-timeline selection → none, the initial `difit .` → HEAD→live range
    - _Requirements: 12.4, 12.5, 12.6_

- [x] 13. Data hook
  - [x] 13.1 Create `useTimeline.ts`
    - Fetch `/api/timeline` (non-OK → `null`); open its own `EventSource` on `/api/watch` through `resolveEventSourceUrl`; refetch on `timelineChanged` when the fingerprint differs; `takeSnapshot()` → `POST /api/snapshots`
    - Tests with mocked `fetch` and `EventSource`
    - _Requirements: 8.5, 11.6, 13.1, 13.2_

- [x] 14. Components
  - [x] 14.1 Create `TimelinePoint.tsx` and `TimelineTrack.tsx` (presentational, vertical, newest on top)
    - Rows with glyph, truncated label and relative time; filled commits, hollow snapshots (dashed for `prompt`, labelled "(your edits)" when unlabelled), distinct live shape at the top, the merge-base and HEAD marks, the `+N older` marker at the bottom, the dimmed live point, the range tint, emphasised endpoints; listbox/option ARIA; roving tabindex
    - Component tests
    - _Requirements: 11.1, 11.2, 11.4, 12.4_

  - [x] 14.2 Add tooltips through the existing `Tooltip` component (short sha, subject or label, trigger, relative time, click hint), plus the notices for an in-progress operation and for the live fallback warning
    - _Requirements: 7.3, 9.2, 11.3_

  - [x] 14.3 Create `TimelineRail.tsx` (container)
    - Right-hand rail (280 px) with its own vertical scroll; collapse to a 32 px dot strip, with the state in `localStorage` (try/catch); wire `useTimeline` and the selection functions; click / Ctrl or Cmd+click call `onSelectDiff`; keep the selection across refetches (no auto-follow); scroll to the top on first render and on new points; pulse new points; render `null` when there's no timeline
    - Tests: the click → selection payload, a range, a 404 hides the rail, a refetch keeps the selection, the collapse state persists
    - _Requirements: 11.1, 11.5, 11.6, 11.8, 12.1, 12.2, 12.3, 13.2, 13.3_

  - [x] 14.4 Mount it in `App.tsx` (about 3 lines, right after `</main>`, hidden when `isMobile`), passing `diffData.baseCommitish`, `diffData.targetCommitish` and `handleRevisionChange`
    - Check by hand that `DiffQuickMenu` and `RevisionDetailModal` still work for branches, staged and working, and that the file-tree resize still works
    - _Requirements: 11.1, 11.8, 14.1, 15.2_

  - [x] 14.5 Create `StaleGroupSection.tsx`: collapsed previous-HEAD sections (short sha, subject, count, expiry) with selectable points when expanded and a 🗑 button (confirm → `DELETE /api/snapshots/groups/:head`)
    - Component tests
    - _Requirements: 5.7, 11.7_

  - [x] 14.6 Snapshot note in UI prompts: `snapshotPromptNote.ts` (filled by `useTimeline`), plus `note: getSnapshotPromptNote(...)` in the `App.tsx` copy-prompt contexts (about 2 lines)
    - Tests: note for snapshot targets, none for `.`
    - _Requirements: 10.5_

- [x] 15. Interaction polish
  - [x] 15.1 Add the "📸 Snapshot" button with an inline result toast (created #n, or the skip reason)
    - _Requirements: 8.5_

  - [x] 15.2 Create `useTimelineHotkeys.ts` (`<` / `>` with `useKey: true`) and add one row to `HelpModal`
    - Test that it doesn't fire while an input is focused
    - _Requirements: 12.7_

  - [x] 15.3 Check the vertical scroll with more than 60 points and two expanded stale groups; check that the rail stays hidden on mobile
    - _Requirements: 11.5, 11.8_

- [x] 16. Final verification
  - [x] 16.1 Run `pnpm check`, `pnpm format`, `pnpm test`, `pnpm build`, `pnpm build:site` and `pnpm knip`; fix any unused exports
    - _Requirements: 15.3, 15.4_

  - [x] 16.2 Run the manual end-to-end checklist from the "Manual Verification" section of `design.md` and record the results there
    - _Requirements: all_

## Optional / Later

- [ ] 17. Make the initial `difit .` view work on an unborn HEAD (empty-tree base)
- [ ] 18. Mobile version of the history rail (drawer)
