import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildSnapshotConfig,
  DEFAULT_SNAPSHOT_CONFIG,
  parseConfigEntries,
  parseDuration,
  parseGitBoolean,
  parseSize,
  readSnapshotConfig,
} from './config.js';
import { createTestRepo, type TestRepo } from './test-repo.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

describe('parseDuration', () => {
  it.each([
    ['7d', 7 * DAY],
    ['24h', 24 * HOUR],
    ['30m', 30 * MINUTE],
    ['45s', 45 * 1000],
    ['2w', 14 * DAY],
    ['0', 0],
    ['00', 0],
    [' 7D ', 7 * DAY],
  ])('parses %j', (input, expected) => {
    expect(parseDuration(input)).toBe(expected);
  });

  it.each(['', '7', '7x', '-1d', '1.5h', 'd', 'forever'])('rejects %j', (input) => {
    expect(parseDuration(input)).toBeNull();
  });
});

describe('parseSize', () => {
  it.each([
    ['5m', 5 * 1024 * 1024],
    ['512k', 512 * 1024],
    ['1g', 1024 ** 3],
    ['1024', 1024],
    ['0', 0],
    ['5M', 5 * 1024 * 1024],
    ['5MiB', 5 * 1024 * 1024],
    ['512kb', 512 * 1024],
  ])('parses %j', (input, expected) => {
    expect(parseSize(input)).toBe(expected);
  });

  it.each(['', 'm', '5t', '-5m', '1.5m', 'big'])('rejects %j', (input) => {
    expect(parseSize(input)).toBeNull();
  });
});

describe('parseGitBoolean', () => {
  it.each([
    [null, true],
    ['true', true],
    ['YES', true],
    ['on', true],
    ['1', true],
    ['false', false],
    ['no', false],
    ['off', false],
    ['0', false],
    ['', false],
  ])('parses %j', (input, expected) => {
    expect(parseGitBoolean(input)).toBe(expected);
  });

  it('rejects other values', () => {
    expect(parseGitBoolean('maybe')).toBeNull();
  });
});

describe('parseConfigEntries', () => {
  it('splits NUL-terminated key/value records, including value-less keys', () => {
    expect(
      parseConfigEntries(
        'difit.snapshot.maxperhead\n10\0difit.snapshot.enabled\0difit.snapshot.exclude\n.env*\0',
      ),
    ).toEqual([
      { key: 'difit.snapshot.maxperhead', value: '10' },
      { key: 'difit.snapshot.enabled', value: null },
      { key: 'difit.snapshot.exclude', value: '.env*' },
    ]);
  });

  it('keeps newlines inside values', () => {
    expect(parseConfigEntries('difit.snapshot.exclude\na\nb\0')).toEqual([
      { key: 'difit.snapshot.exclude', value: 'a\nb' },
    ]);
  });
});

describe('buildSnapshotConfig', () => {
  it('returns the defaults when nothing is set', () => {
    expect(buildSnapshotConfig([])).toEqual({
      enabled: false,
      maxPerHead: 50,
      maxStaleGroups: 2,
      staleTtlMs: 7 * DAY,
      maxUntrackedFiles: 5000,
      maxFileSize: 5 * 1024 * 1024,
      exclude: [],
    });
  });

  it('does not share the exclude array with the defaults', () => {
    const config = buildSnapshotConfig([{ key: 'difit.snapshot.exclude', value: 'x' }]);
    expect(config.exclude).toEqual(['x']);
    expect(DEFAULT_SNAPSHOT_CONFIG.exclude).toEqual([]);
  });

  it('lets the last value of a scalar key win, as git does', () => {
    const config = buildSnapshotConfig([
      { key: 'difit.snapshot.maxperhead', value: '10' },
      { key: 'difit.snapshot.maxperhead', value: '20' },
    ]);
    expect(config.maxPerHead).toBe(20);
  });

  it('falls back to the default with a warning for invalid values', () => {
    const onWarning = vi.fn();
    const config = buildSnapshotConfig(
      [
        { key: 'difit.snapshot.maxperhead', value: '0' },
        { key: 'difit.snapshot.stalettl', value: 'forever' },
        { key: 'difit.snapshot.maxfilesize', value: null },
        { key: 'difit.snapshot.enabled', value: 'maybe' },
      ],
      onWarning,
    );
    expect(config).toEqual(DEFAULT_SNAPSHOT_CONFIG);
    expect(onWarning).toHaveBeenCalledTimes(4);
    expect(onWarning).toHaveBeenCalledWith(
      'difit: invalid value "forever" for difit.snapshot.stalettl; using the default (604800000)',
    );
  });

  it('resets to the default when a later invalid value overrides a valid one', () => {
    const config = buildSnapshotConfig(
      [
        { key: 'difit.snapshot.maxstalegroups', value: '5' },
        { key: 'difit.snapshot.maxstalegroups', value: 'lots' },
      ],
      () => {},
    );
    expect(config.maxStaleGroups).toBe(2);
  });

  it('warns about unknown keys and ignores them', () => {
    const onWarning = vi.fn();
    expect(
      buildSnapshotConfig([{ key: 'difit.snapshot.maxperhed', value: '3' }], onWarning),
    ).toEqual(DEFAULT_SNAPSHOT_CONFIG);
    expect(onWarning).toHaveBeenCalledWith(
      'difit: ignoring unknown config key difit.snapshot.maxperhed',
    );
  });

  it('accepts maxStaleGroups=0 and staleTtl=0', () => {
    const config = buildSnapshotConfig([
      { key: 'difit.snapshot.maxstalegroups', value: '0' },
      { key: 'difit.snapshot.stalettl', value: '0' },
    ]);
    expect(config.maxStaleGroups).toBe(0);
    expect(config.staleTtlMs).toBe(0);
  });
});

describe('readSnapshotConfig', () => {
  let repo: TestRepo | null = null;

  afterEach(async () => {
    await repo?.cleanup();
    repo = null;
  });

  it('returns the defaults in a repository without difit config', async () => {
    repo = await createTestRepo();
    expect(await readSnapshotConfig({ toplevel: repo.dir })).toEqual(DEFAULT_SNAPSHOT_CONFIG);
  });

  it('reads every key from the local git config', async () => {
    repo = await createTestRepo();
    await repo.git('config', 'difit.snapshot.enabled', 'true');
    await repo.git('config', 'difit.snapshot.maxPerHead', '10');
    await repo.git('config', 'difit.snapshot.maxStaleGroups', '0');
    await repo.git('config', 'difit.snapshot.staleTtl', '24h');
    await repo.git('config', 'difit.snapshot.maxUntrackedFiles', '100');
    await repo.git('config', 'difit.snapshot.maxFileSize', '512k');
    await repo.git('config', '--add', 'difit.snapshot.exclude', '.env*');
    await repo.git('config', '--add', 'difit.snapshot.exclude', 'data/');

    expect(await readSnapshotConfig({ toplevel: repo.dir })).toEqual({
      enabled: true,
      maxPerHead: 10,
      maxStaleGroups: 0,
      staleTtlMs: 24 * HOUR,
      maxUntrackedFiles: 100,
      maxFileSize: 512 * 1024,
      exclude: ['.env*', 'data/'],
    });
  });

  it('treats a value-less boolean key as true', async () => {
    repo = await createTestRepo();
    await repo.writeFiles({ '.git/config.extra': '[difit "snapshot"]\n\tenabled\n' });
    await repo.git('config', 'include.path', 'config.extra');
    expect((await readSnapshotConfig({ toplevel: repo.dir })).enabled).toBe(true);
  });

  it('reports invalid values through onWarning', async () => {
    repo = await createTestRepo();
    await repo.git('config', 'difit.snapshot.maxFileSize', 'huge');
    const onWarning = vi.fn();
    const config = await readSnapshotConfig({ toplevel: repo.dir }, { onWarning });
    expect(config.maxFileSize).toBe(DEFAULT_SNAPSHOT_CONFIG.maxFileSize);
    expect(onWarning).toHaveBeenCalledOnce();
  });
});
