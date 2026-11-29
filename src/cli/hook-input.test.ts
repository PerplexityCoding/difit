import { promises as fs } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  getDifitStateDir,
  labelFromPrompt,
  MAX_LABEL_SESSIONS,
  parseHookInput,
  resolveHookLabel,
  triggerForEvent,
} from './hook-input.js';

describe('parseHookInput', () => {
  it('reads the fields difit uses', () => {
    const input = parseHookInput(
      JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        session_id: 'abc-123',
        cwd: '/work/project',
        prompt: 'fix the parser',
        transcript_path: '/ignored',
      }),
    );
    expect(input).toEqual({
      event: 'UserPromptSubmit',
      sessionId: 'abc-123',
      cwd: '/work/project',
      prompt: 'fix the parser',
    });
  });

  it.each([
    ['empty input', ''],
    ['invalid JSON', '{not json'],
    ['a JSON array', '[1, 2]'],
    ['JSON null', 'null'],
    ['wrong field types', JSON.stringify({ hook_event_name: 3, session_id: {}, cwd: ['x'] })],
    ['blank strings', JSON.stringify({ hook_event_name: ' ', session_id: '', prompt: '\n' })],
  ])('tolerates %s', (_name, raw) => {
    expect(parseHookInput(raw)).toEqual({ event: null, sessionId: null, cwd: null, prompt: null });
  });
});

describe('triggerForEvent', () => {
  it.each([
    ['UserPromptSubmit', 'prompt'],
    ['Stop', 'stop'],
    ['SubagentStop', 'cli'],
    [null, 'cli'],
  ] as const)('maps %s to %s', (event, trigger) => {
    expect(triggerForEvent(event)).toBe(trigger);
  });
});

describe('labelFromPrompt', () => {
  it('keeps the first line only', () => {
    expect(labelFromPrompt('refactor the parser\n\ninto two passes')).toBe('refactor the parser');
  });

  it('skips leading blank lines and strips control characters', () => {
    expect(labelFromPrompt('\n  \r\nfix\tthe\u0007 bug  ')).toBe('fix the bug');
  });

  it('truncates to 80 characters', () => {
    const label = labelFromPrompt('é'.repeat(200));
    expect(Array.from(label ?? '')).toHaveLength(80);
    expect(label?.endsWith('…')).toBe(true);
  });

  it('returns null without a usable prompt', () => {
    expect(labelFromPrompt(null)).toBeNull();
    expect(labelFromPrompt(' \n\t')).toBeNull();
  });

  // difit fork (claude replies): turns started by difit channel events (R10.4).
  it('labels a difit channel prompt with its comment count', () => {
    const event = (count: number) =>
      `<channel source="difit" request_id="r1-1" thread_ids="t1" kind="batch" port="4966" base="HEAD" target="." count="${count}">\ndifit review: …\n</channel>`;
    expect(labelFromPrompt(event(3))).toBe('💬 review: 3 comments');
    expect(labelFromPrompt(`\n${event(1)}`)).toBe('💬 review: 1 comment');
    // Several events delivered together on one turn.
    expect(labelFromPrompt(`${event(2)}\n\n${event(5)}`)).toBe('💬 review: 7 comments');
    expect(labelFromPrompt('<channel source="difit">x</channel>')).toBe('💬 review');
  });

  it('leaves other prompts that mention a channel tag alone', () => {
    expect(labelFromPrompt('explain <channel source="difit" count="2">')).toBe(
      'explain <channel source="difit" count="2">',
    );
    expect(labelFromPrompt('<channel source="slack" count="2">hi</channel>')).toBe(
      '<channel source="slack" count="2">hi</channel>',
    );
  });
});

describe('getDifitStateDir', () => {
  let saved: string | undefined;

  beforeEach(() => {
    saved = process.env.DIFIT_CONFIG_DIR;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env.DIFIT_CONFIG_DIR;
    else process.env.DIFIT_CONFIG_DIR = saved;
  });

  it('honours DIFIT_CONFIG_DIR', () => {
    process.env.DIFIT_CONFIG_DIR = '/custom/difit';
    expect(getDifitStateDir()).toBe('/custom/difit/state');
  });

  it('defaults to ~/.difit/state', () => {
    delete process.env.DIFIT_CONFIG_DIR;
    expect(getDifitStateDir()).toBe(join(homedir(), '.difit', 'state'));
  });
});

describe('resolveHookLabel', () => {
  let stateDir: string;

  const prompt = (sessionId: string | null, text: string | null, now?: number) =>
    resolveHookLabel(
      { event: 'UserPromptSubmit', sessionId, cwd: null, prompt: text },
      { stateDir, now },
    );
  const stop = (sessionId: string | null) =>
    resolveHookLabel({ event: 'Stop', sessionId, cwd: null, prompt: null }, { stateDir });
  const readState = async () =>
    JSON.parse(await fs.readFile(join(stateDir, 'labels.json'), 'utf8')) as {
      sessions: Record<string, { label: string }>;
    };

  beforeEach(async () => {
    stateDir = join(await fs.mkdtemp(join(tmpdir(), 'difit-hook-state-')), 'state');
  });

  afterEach(async () => {
    await fs.rm(join(stateDir, '..'), { recursive: true, force: true });
  });

  it('gives the Stop snapshot the label of the prompt of the same session', async () => {
    expect(await prompt('s1', 'add login form\nwith validation')).toBe('add login form');
    expect(await prompt('s2', 'other session')).toBe('other session');
    expect(await stop('s1')).toBe('add login form');
    expect(await stop('s2')).toBe('other session');
    expect(await stop('unknown')).toBeNull();
  });

  it('replaces the label on the next prompt', async () => {
    await prompt('s1', 'first');
    await prompt('s1', 'second');
    expect(await stop('s1')).toBe('second');
  });

  it('forgets the previous label when a prompt has no usable text', async () => {
    await prompt('s1', 'first');
    expect(await prompt('s1', '   ')).toBeNull();
    expect(await stop('s1')).toBeNull();
  });

  it('labels a prompt without a session id but remembers nothing', async () => {
    expect(await prompt(null, 'no session')).toBe('no session');
    expect(await stop(null)).toBeNull();
    await expect(fs.access(join(stateDir, 'labels.json'))).rejects.toThrow();
  });

  it('ignores other events', async () => {
    await prompt('s1', 'first');
    expect(
      await resolveHookLabel(
        { event: 'SubagentStop', sessionId: 's1', cwd: null, prompt: 'x' },
        { stateDir },
      ),
    ).toBeNull();
  });

  it(`keeps only the ${MAX_LABEL_SESSIONS} most recent sessions`, async () => {
    for (let i = 0; i < MAX_LABEL_SESSIONS + 5; i++) {
      await prompt(`s${i}`, `label ${i}`, 1_000 + i);
    }
    const sessions = Object.keys((await readState()).sessions);
    expect(sessions).toHaveLength(MAX_LABEL_SESSIONS);
    expect(sessions).not.toContain('s0');
    expect(sessions).toContain(`s${MAX_LABEL_SESSIONS + 4}`);
    expect(await stop('s4')).toBeNull();
    expect(await stop('s5')).toBe('label 5');
  });

  it('treats a corrupt state file as empty and leaves no temp files', async () => {
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(join(stateDir, 'labels.json'), '{"sessions": {"s1": "not an entry"');
    expect(await stop('s1')).toBeNull();
    await prompt('s1', 'recovered');
    expect(await stop('s1')).toBe('recovered');
    expect(await fs.readdir(stateDir)).toEqual(['labels.json']);
  });
});
