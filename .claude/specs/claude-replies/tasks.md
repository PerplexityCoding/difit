# Implementation Plan

**Status: finished (2026-11-29).** Phases 0–4 and 6 are done; merged into `main` as `8805b60`. Phase 5 (plan B) was not needed because channels work, and tasks 13 and 15 stay optional.

Fork-only work (no upstream PRs), on branch `feat/claude-replies`. Each session: do the next 2–4 unchecked tasks, tick them, run `pnpm check && pnpm test` (plus `pnpm build` at the end of each phase), and commit using Conventional Commit prefixes, e.g. `feat(claude-replies): …`. Keep new logic in new files and keep edits to existing files to wiring only (Requirement 14).

## Phase 0 — Channels spike (throwaway)

Work in a scratch repository **outside the fork** (e.g. `~/tmp/difit-channel-spike`). Nothing from this phase is committed to the fork except the results written into `design.md`.

- [x] 0. Spike (conditional GO; see design.md "Spike Results")
  - [x] 0.1 Version, login and a minimal channel server
    - Record `claude --version` and the login type (claude.ai or Console API key)
    - Minimal Node server with `@modelcontextprotocol/sdk` at the exact version planned for the fork: low-level `Server`, capabilities `experimental['claude/channel']` + `tools`, an `instructions` string, a `reply` tool that logs its input to a file, a "hello" `notifications/claude/channel` on connect, and a `127.0.0.1` HTTP `POST /push` that sends its body as a channel event
    - Register it in the scratch repo's `.mcp.json`; start `claude --dangerously-load-development-channels server:spike`
    - Done 2026-11-29, except the dev-flag launch: the user asked that no `--dangerously-*` command be run for them, so it moved to 0.4
    - _Requirements: 4.1, 11.2_

  - [x] 0.2 Observe and record
    - Whether an event on an idle session starts a turn; how a busy session groups 3 events pushed during one turn
    - Whether `UserPromptSubmit` and `Stop` fire on a channel turn, and what `prompt` contains (log hook stdin to a file)
    - The server process's cwd and env (`CLAUDE_PROJECT_DIR`?)
    - Whether the `initialize` client capabilities reveal that the channel is registered (compare with and without the flag)
    - Behaviour without the flag (events dropped? any error?)
    - Whether `--channels server:spike` works
    - The negotiated protocol revision; how `meta` keys with `-` or `.` are handled; how `content` is wrapped
    - Done 2026-11-29 for everything that doesn't need the dev flag. Idle/busy delivery, hooks on channel turns and the content escaping are still open (0.4)
    - _Requirements: 3.1, 6.2, 7.3, 10.3, 10.4, 10.5_

  - [x] 0.3 Write the results into `design.md` ("Spike Results") with a go/no-go
    - Adjust the design where an observation contradicts it (meta wrapping, channel-registered signal, hooks), and answer open question 5 if `UserPromptSubmit` doesn't fire
    - No-go → do Phase 5 (plan B) right after Phase 1, and skip Phase 2 except the shared pieces it needs (`discovery.ts`, `sse-parser.ts`)
    - _Requirements: 10.4, 10.5, 12.6_

  - [ ] 0.4 **Manual, by the user:** the dev-flag run (`~/tmp/difit-channel-spike/MANUAL.md` + `push-tests.sh`, about 5 min). Record the open rows of "Spike Results". A no-go only if events never start a turn even with the flag
    - _Requirements: 10.3, 10.4, 10.5_

## Phase 1 — Server core

- [x] 1. Types and pure logic
  - [x] 1.1 Create `src/types/claudeReplies.ts` (all types from design §1), and add `ClaudeChangedWatchEvent` to the `WatchEvent` union in `src/types/watch.ts`
    - Decide where the two client/server shared modules live (`src/server/claude-replies/` or `src/utils/`), based on how `tsconfig.cli.json` and the Vite build handle the import
    - Done: `src/utils/claudeThreadRules.ts` (the unsent rule + `viewThread`) and `src/utils/claudeReplyFooter.ts`, next to the existing shared `snapshotPromptNote.ts`
    - Check that `useFileWatch` ignores the unknown event type (the existing test for `timelineChanged` covers the pattern)
    - _Requirements: 6.7, 14.1_

  - [x] 1.2 Create `thread-status.ts` and `unsentThreads.ts`
    - Reducer with `send`, `ack`, `ackTimeout`, `claim`, `reply`, `bridgeGone` and `view`; version bump on change; 90 s stall derived on read; dedupe by last message id + body hash
    - Table tests for every transition (design §2), stall at 89 s vs 91 s, edit after send, late claim, reply then new user message; `unsentThreads` tests for the author rule
    - _Requirements: 6.1, 6.2, 6.3, 6.4, 6.5, 6.8, 8.2, 8.5_

  - [x] 1.3 Create `sanitize.ts` and `event-format.ts`
    - Header, location, `<diff>` excerpt, `<untrusted_code>`, conversation with `▶ NEW`, snapshot note, caps (80 lines / 8 KB, 4 KB per message), splitting at 20 with "part k of n", fixed meta set
    - Snapshot tests and injection tests (closing tags, `</channel>`, bidi overrides, control characters), meta key pattern test
    - _Requirements: 1.4, 3.1, 3.2, 3.3, 3.4, 3.5, 3.6, 3.7, 9.6_

  - [x] 1.4 Create `selection-key.ts` (`parseDiffSelectionKey`) and `reply-footer.ts` (format + parse)
    - Round-trip tests against `getDiffSelectionKey`; footer forms `from #n`, `from HEAD`, `no file changes since #n`, `no file changes`
    - _Requirements: 4.5, 5.4_

- [x] 2. Security and registry
  - [x] 2.1 Create `security.ts`: Host check, browser token, JSON content type, Origin, bridge Bearer token (constant-time), `noCors`, `isLoopbackBind`
    - Tests on an ephemeral express app for each rejection case and for the global CORS header being stripped
    - _Requirements: 9.1, 9.2, 9.3, 9.4_

  - [x] 2.2 Create `registry.ts`: atomic write with 0600 in a 0700 dir, removal by the owning pid only, listing with ownership/mode problems, `isPidAlive`, `checkHealth`
    - Tests with a temp `DIFIT_CONFIG_DIR` (via `getDifitStateDir`): modes, dead pid, foreign pid on removal, a group-readable file reported as a problem
    - _Requirements: 7.1, 7.2, 9.5_

  - [x] 2.3 Origin check on every existing `/api` write (open question 3, answered yes): `rejectCrossOriginWrites` in `security.ts` (absent or loopback-with-our-port `Origin` passes) and one `app.use` line in `server.ts`
    - Tests: a foreign-origin `text/plain` POST to `/api/comments` → 403; no `Origin` (CLI) and same-origin pass
    - _Requirements: 9.2_

- [x] 3. Routes
  - [x] 3.1 Create `bridge-hub.ts`: clients in connection order, newest active, `active` hand-over events, 15 s pings, dispatch to the active client only, 5 s ack timer, grace period (0 s `mcp`, 10 s `wait`)
    - Tests with fake SSE responses and fake timers
    - _Requirements: 6.3, 7.5, 7.7, 12.2_

  - [x] 3.2 Create `routes.ts`: `registerClaudeReplies(deps)` with the browser routes (`session`, `state`, `send`) and `start()` / `stop()` (registry write/remove, feature off on a non-loopback bind, 503 before `start`)
    - `send`: merge the client threads first, select unsent threads, follow-up rules (exactly one thread, must contain a `Claude` message), split, dispatch, mark sent, broadcast `claudeChanged`; 409 without a bridge client
    - Tests on an ephemeral express app with a fake comments accessor
    - _Requirements: 1.2, 1.4, 1.5, 1.6, 2.1, 2.2, 7.1, 7.7, 8.1, 8.2, 9.4_

  - [x] 3.3 Add the bridge routes: `health`, `bridge/stream`, `ack`, `claim`, `threads/:id/replies`, `threads`, `threads/:id/diff`
    - Reply: snapshot first (created / unchanged / clean / unavailable / failed), footer, append as `Claude` through the accessor, mark replied; body limits; 404 for a resolved thread
    - Tests: the full send → stream → ack → claim → reply cycle; `/api/comments` and `/api/comment-imports` never dispatch; the reply route never dispatches
    - _Requirements: 4.2, 4.3, 4.4, 4.5, 5.3, 5.4, 5.5, 6.1, 8.3, 9.3_

- [x] 4. Wiring and local history
  - [x] 4.1 Add `'reply'` to `SnapshotTrigger` (`src/types/localHistory.ts`), `TRIGGERS` (`snapshot-store.ts`) and `TRIGGER_NAMES` (`timelineFormat.ts`, "Claude's fix for a review comment"); add `takeSnapshot({ trigger, label })` and `snapshotInfo(sha)` to `registerLocalHistory` (`local-history/routes.ts`)
    - Tests: a `reply` snapshot parses back with its trigger; `takeSnapshot` returns `{ result, latest }` and ignores `difit.snapshot.enabled`
    - _Requirements: 5.3, 5.7, 10.1, 10.2_

  - [x] 4.2 Wire `server.ts` (about 15 lines): the comments accessor (`findThread`, `listThreads`, `appendMessage`, `mergeThreads`, `getDiff`) over `commentSessions`, `getOrCreateCommentSession`, `updateCommentSession` and the diff cache; `registerClaudeReplies(...)` next to `registerLocalHistory`; `await claude.start({ port, address, host })` after listen
    - Smoke test (`src/server/claude-replies/server-smoke.test.ts`): start the real server on a temp repo, read the registry file, open the bridge stream, send with the browser token, reply with `snapshot: true`, check the `Claude` message, the footer and the registry removal on stop; stdin mode → `snapshot_status: unavailable`
    - _Requirements: 5.3, 5.5, 7.1, 13.2, 13.4, 14.2_

## Phase 2 — Bridge (`difit mcp`)

- [x] 5. Dependency and discovery
  - [x] 5.1 Add `@modelcontextprotocol/sdk` to `package.json` at the exact version validated in the spike (no caret); check that `pnpm knip` is happy and that `dist/` runs with it
    - Done: `pnpm add -w -E` (the root is a workspace); knip is clean and `dist/cli/index.js mcp` runs
    - _Requirements: 4.1, 14.4_

  - [x] 5.2 Create `src/cli/mcp/discovery.ts` and `sse-parser.ts`
    - Repo root from `--repo` or `git rev-parse --show-toplevel` (realpath); registry listing with the ownership/mode filter; liveness; `fs.watch` + 2 s poll; `--port` pinning
    - Tests with a temp registry: a server that appears later, a stale entry, a foreign repo, a bad file mode; SSE parser tests
    - _Requirements: 7.2, 7.3, 7.4, 9.5_

- [x] 6. Links, tools and the command
  - [x] 6.1 Create `server-link.ts`: SSE over `fetch` with the bridge headers, backoff 0.5 → 5 s, 401 closes the link, REST helpers with timeouts, ack after the notification
    - Tests: reconnect after the server ends the stream (fake timers), two servers at once, 401
    - Done with an injected short backoff (`backoffMs: [10, 20]`) on real timers instead of fake timers, against a fake difit server; also a 45 s idle timeout (no pings → reconnect)
    - _Requirements: 7.4, 7.5_

  - [x] 6.2 Create `tools.ts`, `instructions.ts` and `bridge.ts`
    - Low-level `Server` with `experimental['claude/channel']` + `tools` (no permission capability), JSON-schema tools `claim`, `reply`, `get_comments`, `get_diff`, the `threadId → link` map with a refresh on miss, `isError` results; stderr + `mcp.log` logging only; exit 0 when stdin closes
    - Tests with the SDK's `InMemoryTransport` against an ephemeral server running the Phase 1 routes: capabilities, a `channel` SSE event becoming a notification with the same meta, each tool's success and error path; an instructions drift test
    - _Requirements: 4.1, 4.2, 4.3, 4.4, 4.5, 4.6, 4.7, 4.8, 5.1, 5.2, 5.8_

  - [x] 6.3 Create `src/cli/mcp/index.ts` (`difit mcp [--repo] [--port]`) and add `.addCommand(createMcpCommand())` to `src/cli/index.ts`; test in `index.test.ts` that `difit mcp --help` lists the command and that stdout stays clean on startup
    - Done: the test lives in `src/cli/mcp/index.test.ts` (the root `index.test.ts` never imports `index.ts`); it drives `runMcpBridge` over `PassThrough` streams
    - _Requirements: 7.3, 14.2_

  - [x] 6.4 Both hook branches (spike adjustment 1): the `💬 review: N comments` label rule for prompts starting with `<channel source="difit"` (`hook-input.ts`), and the deduplicated `prompt` snapshot on send when `difit.snapshot.enabled` is set (`routes.ts`), with tests
    - Done: the label rule sums `count` over every difit channel tag (events grouped on one turn); the snapshot on send was already built in Phase 1
    - _Requirements: 10.3, 10.4, 10.5_

## Phase 3 — Web UI

- [x] 7. Data hook and context
  - [x] 7.1 Create `useClaudeReplies.ts`
    - Session (404 or disabled → unavailable), browser token in a ref, state fetch, its own `EventSource` on `/api/watch` with refetch on `claudeChanged`, `unsentCount`, `viewFor`, `sendAll`, `queueFollowup` with the pending set and the 5 s drop
    - Tests with mocked `fetch` and `EventSource`, including "a thread update without a queued id never sends"
    - Done: `sendAll` returns `{ ok, response } | { ok: false, error }` (so the button can say "Claude is not connected"); a 403 on `state` reloads the session once (server restarted on the same port); `queueFollowup` does nothing while disconnected (R2.4); the `send-failed` note is client-side and tied to the message it failed for
    - _Requirements: 1.1, 1.2, 1.5, 2.1, 2.3, 2.4, 2.5, 6.7, 8.4_

  - [x] 7.2 Create `ClaudeRepliesContext.tsx` (provider + `useClaudeRepliesContext`, carrying `onSelectDiff`)
    - _Requirements: 5.6, 14.1_

- [x] 8. Components and wiring
  - [x] 8.1 Create `SendToClaudeButton.tsx`: the pill (`●` / `○` / `◐ channels off`), the bridge list tooltip, the button with count, disabled state with the launch-command tooltip, inline send result
    - Component tests
    - _Requirements: 1.1, 1.6, 7.6_

  - [x] 8.2 Create `ClaudeThreadBadge.tsx` (every view kind, stalled hint) and mount it in `CommentThreadCard.tsx` (1 line)
    - Component tests
    - _Requirements: 6.2, 6.3, 6.5, 6.6_

  - [x] 8.3 Wire `App.tsx` (about 6 lines): `useClaudeReplies`, `<ClaudeRepliesProvider>`, `<SendToClaudeButton />` in the header (hidden on mobile), `claude.queueFollowup(threadId)` in `handleReplyToThread`
    - Check by hand that commenting, replying, resolving and the history rail behave as before with no bridge connected
    - Done: the provider wraps the existing tree through a `page` variable, so the JSX keeps its indentation (App.tsx +20 lines, no re-indent); `App.test.tsx` mocks the hook like it mocks `TimelineRail`. Checked in headless Chromium against `dist/` (see design.md, "Implementation Notes (Phase 3)")
    - _Requirements: 1.3, 2.1, 2.3, 13.5, 14.2_

  - [x] 8.4 Create `SnapshotRefLink.tsx` and split the footer off `Claude` messages in `ThreadMessageItem` (`CommentThreadCard.tsx`, about 2 lines)
    - Tests: link only on `Claude` messages, click → `onSelectDiff(from, to)`, "no file changes" as muted text
    - Done: `splitClaudeFooter(message)` lives in `SnapshotRefLink.tsx`; CommentThreadCard.tsx +7 lines (badge, split, link)
    - _Requirements: 5.4, 5.6_

- [x] 9. Static site
  - [x] 9.1 Make `/api/claude/*` return 404 in `staticApiBridge.ts`, with a test; run `pnpm build:site` and check that nothing Claude-related renders
    - Done: 404 for every `/api/claude/*` path, tested; `pnpm build:site` passes, and the hook renders nothing on a 404
    - _Requirements: 13.1_

## Phase 4 — Setup and docs

- [x] 10. Commands and README
  - [x] 10.1 Create `src/cli/mcp/install.ts`: `difit mcp install [--print] [--force] [--repo]`, which merges `.mcp.json` with `process.execPath` and the resolved CLI path, prints the launch command, the alias, `claude --version` and the login/preview note
    - Tests: absent, empty and populated `.mcp.json`; other keys kept; `--print` writes nothing; a differing entry needs `--force`; `claude` missing → warning
    - Done: an up-to-date entry isn't rewritten; invalid JSON or a wrong shape → exit 1, nothing written; a CLI path that isn't a `.js` build (`pnpm dev`) → exit 1; a warning when git tracks `.mcp.json`
    - _Requirements: 11.1, 11.2_

  - [x] 10.2 Add `difit mcp status [--json]`: registry entries (live/stale with the reason) and, per live server, its bridge clients (from `/api/claude/health`, which gains a `bridges` field)
    - Tests with a temp registry and an ephemeral server
    - Done: `/api/claude/health` already had `bridges` (Phase 1); `fetchHealth` in `registry.ts` gives the stale reason (pid dead, no answer, token rejected, port reused); `src/cli/mcp/status.ts`; the bridge token is never printed, not even with `--json`
    - _Requirements: 11.3_

  - [x] 10.3 Add a "Claude replies (fork)" section to `README.md`: setup with `difit mcp install`, the launch flag and alias, the login requirement, the research-preview caveat, what the badges mean, and the plan B pointer
    - _Requirements: 11.4_

## Phase 5 — Plan B (only if the spike is a no-go, or later as an optional extra)

Not needed: the spike was a GO and channels work in real use. Left unchecked as an optional extra.

- [ ] 11. `difit comment wait`
  - [ ] 11.1 Create `src/cli/comment-wait.ts` with `wait [--port] [--repo] [--timeout 600] [--json]` (bridge client of kind `wait`, prints the first event, acks it, exit 0 / 3 on timeout / 1 on error), plus `claim <threadId…>` and `reply <threadId> [--snapshot] [--body]`; add them to `comment.ts` (1 line)
    - Tests against an ephemeral server: event printed and acked, timeout exit code, grace period keeps `connected` true for 10 s, `claim` and `reply` hit the same routes as the tools; `difit comment add|get|resolve` output unchanged
    - _Requirements: 12.1, 12.2, 12.3, 12.5, 13.3_

  - [ ] 11.2 Write `.claude/skills/difit-claude-replies/SKILL.md` (background `wait` → claim → handle → reply → wait again, the same rules as the instructions text) and try it once by hand
    - _Requirements: 12.4_

## Phase 6 — Final verification

- [x] 12. Quality gates and end to end
  - [x] 12.1 Run `pnpm check`, `pnpm format`, `pnpm test`, `pnpm build`, `pnpm build:site` and `pnpm knip`; fix any unused exports
    - Done 2026-11-29 on `main` (`8805b60`): `pnpm check`, `oxfmt --check src`, `pnpm test` (109 files, 1524 passed, 2 skipped), `pnpm build`, `pnpm build:site` and `pnpm knip` all clean
    - _Requirements: 14.3, 14.4_

  - [x] 12.2 Run the manual end-to-end checklist from the "Manual Verification" section of `design.md` (5 comments → send → 2 answers + 3 fixes with snapshots #5–#7; a follow-up; Claude closed → button disabled; difit restart → bridge reconnects; no flag → not picked up) and record the results there
    - Done 2026-11-29: confirmed by the user in real use with Claude Code; see design.md "Manual Verification"
    - _Requirements: all_

## Optional / Later

- [ ] 13. Permission relay (`claude/channel/permission`), so that edit approvals can be given from the web UI
- [x] 14. Origin check on all existing `/api` writes (open question 3): answered yes, moved to task 2.3
- [ ] 15. Registry-based port discovery for `difit comment add|get|resolve` (open question 4), if the answer is yes
