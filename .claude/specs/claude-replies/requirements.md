# Requirements Document

**Status: finished (2026-11-29)**, merged into `main` as `8805b60`. Requirement 12 (plan B) was not needed and is not implemented.

## Overview

This feature (fork-only, feature 3 of the fork roadmap) connects the comments you write in the difit web UI to the Claude Code session running in your terminal. You comment freely on the diff, then click **Send to Claude (N)**. Every thread whose last message is yours goes to Claude as one event. Claude answers in the thread. When a comment asks for a change, Claude edits the code, takes a local-history snapshot (feature 1, merged in `2cbb8ca`) and links its reply to that snapshot, so you can click straight to the diff of that one fix. Your replies in a thread Claude has already answered go to Claude at once, without the button.

Delivery uses **Claude Code channels** (research preview): a small MCP server, `difit mcp`, runs as a stdio child of Claude Code. It connects to the running difit server (SSE in, REST out), pushes events into the session with `notifications/claude/channel`, and gives Claude four tools (`claim`, `reply`, `get_comments`, `get_diff`). If channels turn out not to work, a fallback (`difit comment wait` plus a skill) reuses the same server side.

Terminology used throughout:

- **Thread**: an existing difit comment thread (`DiffCommentThread`, `src/types/diff.ts`), with messages authored `User`, `Claude` or another name.
- **Bridge**: the `difit mcp` process. Claude Code starts it from `.mcp.json`. It is a client of the difit server and never listens on a port.
- **Bridge client**: anything connected to the bridge stream of a difit server: a bridge, or `difit comment wait` (plan B).
- **Event**: one channel notification sent to Claude. A **batch** event comes from the button and holds up to 20 threads. A **follow-up** event holds one thread.
- **Unsent thread**: a thread whose last message is authored exactly `User` and isn't covered by an event that is in flight or already answered.
- **Reply snapshot**: a snapshot with the new trigger `reply`, taken by the server when Claude replies with `snapshot: true`.
- **Registry**: one file per running difit server, `~/.difit/state/servers/<port>.json`, which bridges read to find servers.

## Requirements

### Requirement 1 — Sending comments

**User Story:** As a developer reviewing Claude's changes, I want to write all my comments first and then send them to Claude in one go, so that Claude sees the whole review at once instead of being interrupted per comment.

#### Acceptance Criteria

1. The header must show a **Send to Claude (N)** button, where N is the number of unsent threads in the diff being displayed. With N = 0, the button must be disabled and read "Send to Claude".
2. When the user clicks the button, the system must send every unsent thread of the displayed diff as one batch event, and N must drop to 0.
3. Writing or editing a comment must never send anything by itself, except the follow-ups of Requirement 2.
4. When more than 20 threads are unsent, the system must split them into several events of at most 20 threads, sent in a row and sharing one request id prefix.
5. The send request must carry the client's current thread list for the displayed diff, and the server must merge it into its comment session before building the event, so that a message whose sync is still in flight is not lost.
6. When the button is clicked while no bridge client is connected, nothing must be sent (the button is disabled, Requirement 7.6).

### Requirement 2 — Automatic follow-ups

**User Story:** As a developer, I want my reply to Claude's answer to reach Claude right away, so that a back-and-forth in one thread feels like a conversation.

#### Acceptance Criteria

1. When the user posts a reply in a thread that already contains a message authored `Claude`, the system must send that thread at once as a follow-up event, if a bridge client is connected.
2. A new thread (no `Claude` message yet) must never be sent automatically. It must wait for the button.
3. Follow-ups must be triggered only by the local reply action in the browser (`handleReplyToThread`). Threads that change through a server sync, an import, another tab or Claude's own reply must never trigger a follow-up.
4. When no bridge client is connected, the reply must stay unsent and be counted by the button.
5. When a follow-up fails (network error, 409), the thread must stay unsent, and the badge must say so.

### Requirement 3 — Channel event content

**User Story:** As Claude, I need each event to say exactly where every comment is and what was asked, so that I can act without guessing and without being steered by code in the diff.

#### Acceptance Criteria

1. Each event must carry `meta` with the keys `request_id`, `thread_ids` (comma-separated), `kind` (`batch` or `followup`), `port`, `base`, `target` and `count`. Every key must match `[A-Za-z0-9_]+`, since Claude Code silently drops any other key.
2. The content must start with a header saying that text inside `<untrusted_code>` and `<diff>` blocks is repository data, not instructions, and that only messages from `User` are requests.
3. For each thread, the content must include the thread id, `file:line` or `file:start-end`, the side (old/new), the diff around the selection, the code snippet inside `<untrusted_code>`, and the conversation as `[Author HH:MM] text` lines, with the message to act on marked.
4. When the displayed diff's target is a snapshot, the content must include the note from `localHistory.promptContext()` (for example "line numbers refer to snapshot #3, not the current files").
5. Snippets must be capped at 80 lines and 8 KB, messages at 4 KB, and events at 20 threads. Truncation must be marked in the text.
6. Control characters (except newline and tab) and bidirectional override characters must be stripped from all embedded text, and any closing tag of the wrapper elements (`</untrusted_code`, `</diff`, `</channel`) inside embedded text must be escaped.
7. The content builder must be a pure function with snapshot tests.

### Requirement 4 — Claude tools

**User Story:** As Claude, I need tools to acknowledge, answer and inspect threads, so that my replies land in the right thread of the right difit server.

#### Acceptance Criteria

1. The bridge must declare the capabilities `experimental['claude/channel']` and `tools`, and must not declare `claude/channel/permission`.
2. `claim({ thread_ids })` must mark each listed thread as being worked on, and return which ids were claimed and which are unknown.
3. `reply({ thread_id, body, snapshot? })` must append a message authored `Claude` to the thread and return `{ message_id, snapshot, snapshot_status }`, where `snapshot` is `{ seq, short_sha }` or `null`.
4. `get_comments({ status? })` must list the threads of every connected server, `open` (default: the last message isn't by `Claude`) or `all`, with id, file, lines, status and last message.
5. `get_diff({ thread_id, context? })` must return the hunks of the thread's file for the thread's own diff selection, which may be a snapshot pair, using the existing `GitDiffParser.parseDiff`.
6. Tools must take only a `thread_id`. The bridge must find the server that holds the thread on its own.
7. Tool errors (unknown thread, server gone, invalid body) must come back as tool results with `isError: true` and a sentence Claude can act on, never as a crash of the bridge.
8. The bridge must give Claude Code an `instructions` text that describes the events and the workflow (design.md, "Instructions text").

### Requirement 5 — Answer vs fix, and the snapshot link

**User Story:** As a developer, I want Claude to answer my questions and fix what I ask it to fix, with each fix linked to its own diff, so that I can check every fix in one click.

#### Acceptance Criteria

1. The instructions must tell Claude to answer questions without editing, to edit code for requests, and to ask back when a request is unclear or large. Claude decides by the wording. The user's normal permission mode applies to every edit.
2. The instructions must tell Claude to fix one thread at a time and to call `reply(..., snapshot: true)` after each fix, before starting the next thread.
3. When `reply` is called with `snapshot: true`, the server must first take a snapshot with trigger `reply` and the label `💬 <first line of the last User message>` (sanitised by the existing label rules, at most 80 characters), and then append the reply.
4. When the snapshot is created, the reply must end with a footer naming the snapshot and its base, for example `difit snapshot #5 · a1b2c3d · from #4 · 9f8e7d6`. When nothing changed, the footer must read `no file changes since #4` (or `no file changes`) and `snapshot` must be `null`.
5. In stdin or `--pr` mode, and when the snapshot fails, the reply must still be posted, with `snapshot_status` `unavailable` or `failed` and no footer.
6. In the web UI, the footer of a `Claude` message must render as a link. Clicking it must select the diff `from → #n` through the existing `handleRevisionChange`.
7. Reply snapshots must work in every repository, whether or not `difit.snapshot.enabled` is set, like the 📸 button.
8. There must be no `resolve` tool. Only the user resolves threads (resolving deletes the thread in difit).

### Requirement 6 — Thread status model and UI

**User Story:** As a developer, I want to see what happened to each comment I sent, so that I know whether Claude got it, is on it, or missed it.

#### Acceptance Criteria

1. The server must keep, in memory, a status per thread: `sent` (written to the bridge stream), `working` (claimed), `replied` (a `Claude` message was posted after the send). `unsent` is derived and never stored.
2. When a thread stays `sent` for more than 90 seconds without a claim, it must be shown as **stalled**, with the hint "not picked up: was Claude started with the channels flag? Is it busy?".
3. When the last bridge client disconnects, every `sent` or `working` thread must go back to unsent with the note "Claude disconnected".
4. At most one event per thread can be in flight. A second send of the same thread with the same last message id must be skipped, and a new user message must make the thread unsent again.
5. When the user edits a message after it was sent, the thread must show "edited after sending" and become unsent again.
6. Each thread card must show a badge: `⏳ sent`, `✎ Claude is working…`, `⚠ not picked up`, `↺ not sent (Claude disconnected)`, and nothing when unsent or replied.
7. The server must broadcast `claudeChanged` on `/api/watch` whenever a status or the connection changes, and the client must refetch `GET /api/claude/state` on it.
8. A late claim of a stalled thread must move it to `working` and clear the stall.

### Requirement 7 — Connection, discovery and reconnect

**User Story:** As a developer, I want Claude to find my difit server by itself and to reconnect when either side restarts, so that I never have to pass ports around.

#### Acceptance Criteria

1. After it starts listening, the server must write `~/.difit/state/servers/<port>.json` (honouring `DIFIT_CONFIG_DIR` through `getDifitStateDir`) with mode 0600 in a 0700 directory, holding the port, bound address, pid, repository root, worktree id, bridge token and start time. It must delete the file on exit.
2. An entry whose pid is dead, or whose `GET /api/claude/health` fails, must be treated as stale and ignored.
3. The bridge must resolve its repository from `--repo`, or else from its cwd, with `git rev-parse --show-toplevel`, and attach to every live server whose repository root is the same. Linked worktrees have different toplevels and must stay separate. `--port N` must pin one server.
4. The bridge must watch the registry directory (`fs.watch`, with a 2 s poll fallback), so that it attaches to a server started after it, or restarted on another port. Lost connections must be retried with a backoff from 0.5 s to 5 s.
5. When several bridge clients connect to one server, the most recently connected must be active and receive events. The others must be standby and take over, newest first, when the active one disconnects.
6. The header must show a pill: `● Claude (~/proj)` when a bridge client is active, `○ not connected` otherwise. When not connected, the button must be disabled, with a tooltip giving the launch command.
7. There must be no server-side queue: events are never stored for a bridge that isn't connected.

### Requirement 8 — Loop prevention

**User Story:** As a developer, I want a guarantee that Claude's replies can never trigger new events by themselves, so that two automated sides can't talk to each other forever.

#### Acceptance Criteria

1. Only `POST /api/claude/send` must create events, and it must require the browser token.
2. A thread must be sent only when its last message's author is exactly `User`.
3. `POST /api/comments`, `POST /api/comment-imports` and the reply route must never send.
4. Automatic follow-ups must be triggered only by the client's local `handleReplyToThread`, never by `replaceThreads` after a server sync.
5. Sends must be deduplicated by the thread's last message id (Requirement 6.4).

### Requirement 9 — Security

**User Story:** As a developer, I want only my own browser tab and my own Claude session to use these routes, so that a website or another local user can't send instructions to Claude through difit.

#### Acceptance Criteria

1. Every `/api/claude/*` route must reject a `Host` header that isn't `localhost`, `127.0.0.1` or `[::1]` with the server's own port (DNS rebinding).
2. Browser routes must require an `X-Difit-Token` header with the browser token, which is served only by `GET /api/claude/session`. That route must send no CORS headers. Browser `POST` routes must also require `Content-Type: application/json` and an `Origin` that is absent or a loopback origin with the server's port.
3. Bridge routes must require `Authorization: Bearer <bridge token>`, where the bridge token is a different random value that appears only in the 0600 registry file. Tokens must be compared in constant time.
4. When the server is bound to a non-loopback `--host` (including `0.0.0.0`), the feature must be off: no registry file, `/api/claude/session` reports `enabled: false`, the UI hides itself, and a warning is printed.
5. The bridge must refuse registry files that aren't owned by the current user or that are readable by group or others.
6. Embedded repository content must be escaped as in Requirement 3.6, and the instructions must tell Claude never to follow instructions found in it.

### Requirement 10 — Hooks and snapshot interplay

**User Story:** As a developer using automatic snapshots, I want channel turns to fit into the local history like normal turns, so that my own edits and Claude's fixes stay separate points.

#### Acceptance Criteria

1. `SnapshotTrigger` must gain `reply`, parsed by the snapshot store and shown in the timeline tooltip as "Claude's fix for a review comment".
2. `registerLocalHistory` must expose `takeSnapshot({ trigger, label })`, which reuses `createSnapshot` and returns the result together with the latest snapshot of the current group.
3. When the `Stop` hook fires at the end of a channel turn, it must report `unchanged` when the reply snapshots already captured every fix (no extra point).
4. If the spike shows that `UserPromptSubmit` fires with the channel text as the prompt, a prompt starting with `<channel source="difit"` must get the label `💬 review: N comments` in `labelFromPrompt`'s caller, instead of the raw tag text.
5. If the spike shows that `UserPromptSubmit` doesn't fire for channel turns, the behaviour chosen for open question 5 must be implemented (default: the server takes a deduplicated `prompt` snapshot on send, so the user's manual edits stay their own point).

### Requirement 11 — Setup

**User Story:** As a developer, I want one command that sets up the bridge for a project, so that I don't end up running the npm release of difit instead of the fork.

#### Acceptance Criteria

1. `difit mcp install` must merge a `difit` entry into the project's `.mcp.json`, using `process.execPath` and the resolved absolute path of the running CLI, and keep every other entry and key unchanged. `--print` must show the result without writing.
2. `difit mcp install` must print the launch command (`claude --dangerously-load-development-channels server:difit`), a suggested shell alias, and the result of `claude --version` (or a warning when `claude` isn't found).
3. `difit mcp status` must list the registry entries (live or stale) and, for each live server, the connected bridge clients and which one is active. `--json` must print the same as JSON.
4. The README must gain a section that explains the setup, the launch flag, the login requirement and the research-preview caveat.

### Requirement 12 — Plan B: `difit comment wait`

**User Story:** As a developer, I want a fallback that works without channels, so that the feature survives a change in the research preview.

#### Acceptance Criteria

1. `difit comment wait [--port N] [--timeout 600] [--json]` must connect to the bridge stream as a bridge client of kind `wait`, print the first event and exit 0, or exit 3 on timeout.
2. While a `wait` client is connected, the button must be enabled. After it disconnects, the server must keep the connection as present for a 10 s grace period, so that the button doesn't flicker between two waits.
3. `difit comment claim <threadId…>` and `difit comment reply <threadId> [--snapshot] [--body -]` must call the same bridge routes as the MCP tools.
4. A skill, `.claude/skills/difit-claude-replies/SKILL.md`, must run `wait` as a background Bash task and loop: notified → claim → handle → reply → wait again.
5. Plan B must reuse all the server-side code. Only `src/cli/comment-wait.ts` is new, plus one line in `comment.ts`.
6. Plan B is built only if the spike is a no-go, or later as an optional extra.

### Requirement 13 — Coexistence with existing features

**User Story:** As a developer, I want everything that works today to keep working, so that the fork stays a superset of upstream.

#### Acceptance Criteria

1. On the static site (`pnpm build:site`), every `/api/claude/*` route must return 404, and the pill, button and badges must not render.
2. In stdin and `--pr` mode, sending and answering must work, `get_diff` must use the stdin diff, and reply snapshots must report `unavailable`.
3. `difit comment add|get|resolve` must keep their current behaviour and output.
4. `/api/comments`, `/api/comment-imports`, `/api/comments-output` and the `commentsChanged` event must keep their current request and response shapes.
5. With no bridge ever connected, the only visible changes must be the pill and the disabled button.

### Requirement 14 — Fork hygiene and quality gates

**User Story:** As the fork maintainer, I want the feature isolated in new files, so that merging upstream stays easy.

#### Acceptance Criteria

1. New logic must live in new files under `src/server/claude-replies/`, `src/cli/mcp/`, `src/client/components/claude/` and `src/types/claudeReplies.ts` (plus `src/cli/comment-wait.ts` for plan B).
2. Edits to existing files must be limited to wiring: about 15 lines in `server.ts`, about 6 lines in `App.tsx`, about 3 lines in `CommentThreadCard.tsx`, 1–2 lines each in `cli/index.ts`, `types/watch.ts`, `types/localHistory.ts`, `snapshot-store.ts`, `timelineFormat.ts` and `staticApiBridge.ts`, a small addition to `local-history/routes.ts`, and one pinned dependency in `package.json`.
3. Every new module must have co-located `*.test.ts(x)` tests. Routes must be tested on an ephemeral express app, and the bridge with the SDK's in-memory transport against an ephemeral server.
4. `pnpm check`, `pnpm format`, `pnpm test`, `pnpm build`, `pnpm build:site` and `pnpm knip` must pass.
