import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { appendHookLog } from './snapshot-hook.js';

describe('appendHookLog', () => {
  let dir: string;
  let file: string;

  const lines = async () => (await fs.readFile(file, 'utf8')).trimEnd().split('\n');

  beforeEach(async () => {
    dir = await fs.mkdtemp(join(tmpdir(), 'difit-hook-log-'));
    file = join(dir, 'state', 'snapshot.log');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('creates the directory and appends lines', async () => {
    await appendHookLog(file, ['one']);
    await appendHookLog(file, ['two', 'three']);
    expect(await lines()).toEqual(['one', 'two', 'three']);
  });

  it('keeps the last lines once the file exceeds the size limit', async () => {
    const limits = { maxBytes: 100, keepLines: 3 };
    for (let i = 1; i <= 20; i++)
      await appendHookLog(file, [`line ${i} ${'x'.repeat(10)}`], limits);
    const kept = await lines();
    expect(kept.length).toBeLessThanOrEqual(8);
    expect(kept.at(-1)).toBe(`line 20 ${'x'.repeat(10)}`);
    expect((await fs.stat(file)).size).toBeLessThanOrEqual(100 + 20);
  });

  it('swallows write failures', async () => {
    await fs.mkdir(file, { recursive: true }); // a directory where the file should be
    await expect(appendHookLog(file, ['x'])).resolves.toBeUndefined();
  });
});
