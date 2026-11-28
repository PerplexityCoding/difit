/**
 * Claude Code hook input for `difit snapshot --hook`: the stdin JSON payload,
 * the event → trigger mapping, and the per-session label state that lets the
 * `Stop` snapshot inherit the label of the prompt that started the turn.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { sanitizeLabel } from '../server/local-history/snapshot-store.js';
import type { SnapshotTrigger } from '../types/localHistory.js';

export interface HookInput {
  event: string | null;
  sessionId: string | null;
  cwd: string | null;
  prompt: string | null;
}

/** Most recently used sessions kept in `labels.json`. */
export const MAX_LABEL_SESSIONS = 50;

const STATE_VERSION = 1;
const DEFAULT_STDIN_TIMEOUT_MS = 2000;

function stringField(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Never throws: a missing, empty or invalid payload gives all-null fields. */
export function parseHookInput(raw: string): HookInput {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const record =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  return {
    event: stringField(record, 'hook_event_name'),
    sessionId: stringField(record, 'session_id'),
    cwd: stringField(record, 'cwd'),
    prompt: stringField(record, 'prompt'),
  };
}

export function triggerForEvent(event: string | null): SnapshotTrigger {
  if (event === 'UserPromptSubmit') return 'prompt';
  if (event === 'Stop') return 'stop';
  return 'cli';
}

// difit fork (claude replies): a turn started by a difit channel event (R10.4).
const DIFIT_CHANNEL_START = /^\s*<channel\s+source="difit"[\s>]/;
const DIFIT_CHANNEL_TAG = /<channel\s+source="difit"[^>]*>/g;

/** `💬 review: N comments` for a prompt made of difit channel events, summing their `count`. */
function channelPromptLabel(prompt: string | null): string | null {
  if (!prompt || !DIFIT_CHANNEL_START.test(prompt)) return null;
  let count = 0;
  for (const [tag] of prompt.matchAll(DIFIT_CHANNEL_TAG)) {
    count += Number(/\scount="(\d{1,4})"/.exec(tag)?.[1] ?? 0);
  }
  return count > 0 ? `💬 review: ${count} comment${count === 1 ? '' : 's'}` : '💬 review';
}

/** First prompt line, control characters stripped, at most 80 characters. */
export function labelFromPrompt(prompt: string | null): string | null {
  return channelPromptLabel(prompt) ?? sanitizeLabel(prompt);
}

/** `$DIFIT_CONFIG_DIR/state`, or `~/.difit/state`. Outside every repo, so no watcher sees it. */
export function getDifitStateDir(): string {
  const configDir = process.env.DIFIT_CONFIG_DIR?.trim();
  return join(configDir || join(homedir(), '.difit'), 'state');
}

/**
 * Reads the hook payload from stdin. A TTY gives `''` (nothing is piped), and
 * a stdin that never closes is cut off after `timeoutMs`.
 */
export function readStdin(timeoutMs = DEFAULT_STDIN_TIMEOUT_MS): Promise<string> {
  const stdin = process.stdin;
  if (stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const finish = () => {
      clearTimeout(timer);
      stdin.off('data', onData);
      stdin.off('end', finish);
      stdin.off('error', finish);
      stdin.pause();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    stdin.on('data', onData);
    stdin.once('end', finish);
    stdin.once('error', finish);
  });
}

// ---------------------------------------------------------------------------
// Label state: { sessionId → label } in <stateDir>/labels.json

interface LabelEntry {
  label: string;
  updatedAt: number;
}

interface LabelState {
  version: typeof STATE_VERSION;
  sessions: Record<string, LabelEntry>;
}

function isLabelEntry(value: unknown): value is LabelEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.label === 'string' && typeof entry.updatedAt === 'number';
}

/** A missing or corrupt file is an empty state. */
async function readLabelState(file: string): Promise<LabelState> {
  const state: LabelState = { version: STATE_VERSION, sessions: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return state;
  }
  if (typeof parsed !== 'object' || parsed === null) return state;
  const sessions = (parsed as Record<string, unknown>).sessions;
  if (typeof sessions !== 'object' || sessions === null) return state;
  for (const [id, entry] of Object.entries(sessions)) {
    if (isLabelEntry(entry)) state.sessions[id] = entry;
  }
  return state;
}

/** Keeps the `MAX_LABEL_SESSIONS` most recent sessions; writes through a rename. */
async function writeLabelState(file: string, state: LabelState): Promise<void> {
  const kept = Object.entries(state.sessions)
    .sort(([, a], [, b]) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_LABEL_SESSIONS);
  const data: LabelState = { version: STATE_VERSION, sessions: Object.fromEntries(kept) };
  await fs.mkdir(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temp, `${JSON.stringify(data, null, 2)}\n`);
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

/**
 * The label for this hook run:
 * - `UserPromptSubmit`: the prompt's first line, remembered for the session
 *   (an unlabelled prompt forgets the previous turn's label);
 * - `Stop`: the label remembered for the session;
 * - anything else, or no session id: no label.
 */
export async function resolveHookLabel(
  input: HookInput,
  options: { stateDir: string; now?: number },
): Promise<string | null> {
  const file = join(options.stateDir, 'labels.json');
  const now = options.now ?? Date.now();

  if (input.event === 'UserPromptSubmit') {
    const label = labelFromPrompt(input.prompt);
    if (!input.sessionId) return label;
    const state = await readLabelState(file);
    if (label) state.sessions[input.sessionId] = { label, updatedAt: now };
    else if (input.sessionId in state.sessions) delete state.sessions[input.sessionId];
    else return null;
    await writeLabelState(file, state);
    return label;
  }

  if (input.event === 'Stop' && input.sessionId) {
    const state = await readLabelState(file);
    return state.sessions[input.sessionId]?.label ?? null;
  }

  return null;
}
