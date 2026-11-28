import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildGitEnv, GitError, runGit, tryRunGit } from './git-exec.js';

describe('buildGitEnv', () => {
  const leaked = {
    GIT_INDEX_FILE: '/outer/index',
    GIT_DIR: '/outer/.git',
    GIT_WORK_TREE: '/outer',
    GIT_PREFIX: 'sub/',
    GIT_COMMON_DIR: '/outer/.git',
    GIT_OBJECT_DIRECTORY: '/outer/.git/objects',
    PATH: '/usr/bin',
    KEEP_ME: 'yes',
  };

  it('drops inherited repository-locating variables', () => {
    const env = buildGitEnv({}, leaked);
    expect(env.GIT_INDEX_FILE).toBeUndefined();
    expect(env.GIT_DIR).toBeUndefined();
    expect(env.GIT_WORK_TREE).toBeUndefined();
    expect(env.GIT_PREFIX).toBeUndefined();
    expect(env.GIT_COMMON_DIR).toBeUndefined();
    expect(env.GIT_OBJECT_DIRECTORY).toBeUndefined();
    expect(env.PATH).toBe('/usr/bin');
    expect(env.KEEP_ME).toBe('yes');
  });

  it('applies overrides after sanitising, so an explicit index wins', () => {
    const env = buildGitEnv({ GIT_INDEX_FILE: '/tmp/difit-x/index' }, leaked);
    expect(env.GIT_INDEX_FILE).toBe('/tmp/difit-x/index');
    expect(env.GIT_DIR).toBeUndefined();
  });

  it('removes a variable when the override is undefined', () => {
    const env = buildGitEnv({ KEEP_ME: undefined }, leaked);
    expect(env).not.toHaveProperty('KEEP_ME');
  });

  it('forces C messages and disables terminal prompts', () => {
    const env = buildGitEnv({}, { LC_ALL: 'fr_FR.UTF-8' });
    expect(env.LC_ALL).toBe('C');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
  });

  it('does not mutate the base environment', () => {
    const base = { ...leaked };
    buildGitEnv({ X: '1' }, base);
    expect(base).toEqual(leaked);
  });
});

describe('runGit', () => {
  let dir: string;
  const savedIndex = process.env.GIT_INDEX_FILE;
  const savedDir = process.env.GIT_DIR;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-git-exec-')));
    await runGit(['init', '-q', '-b', 'main'], { cwd: dir });
  });

  afterEach(async () => {
    if (savedIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = savedIndex;
    if (savedDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = savedDir;
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns trimmed stdout', async () => {
    const out = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: dir });
    expect(out).toBe('true');
  });

  it('keeps stdout untouched when trim is false', async () => {
    await fs.writeFile(join(dir, ' spaced '), 'x');
    const out = await runGit(['ls-files', '-z', '--others'], { cwd: dir, trim: false });
    expect(out).toBe(' spaced \0');
  });

  it('passes input on stdin', async () => {
    const sha = await runGit(['hash-object', '--stdin'], { cwd: dir, input: 'hello\n' });
    expect(sha).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
  });

  it('ignores a leaked GIT_DIR and GIT_INDEX_FILE from the parent process', async () => {
    process.env.GIT_DIR = join(dir, 'does-not-exist');
    process.env.GIT_INDEX_FILE = join(dir, 'bogus-index');
    await fs.writeFile(join(dir, 'a.txt'), 'a');
    await runGit(['add', 'a.txt'], { cwd: dir });
    await expect(fs.access(join(dir, 'bogus-index'))).rejects.toThrow();
    await expect(fs.access(join(dir, '.git', 'index'))).resolves.toBeUndefined();
  });

  it('rejects with a GitError carrying stderr and the exit code', async () => {
    const error: unknown = await runGit(['rev-parse', '--verify', 'no-such-ref'], {
      cwd: dir,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitError);
    const gitError = error as GitError;
    expect(gitError.exitCode).toBe(128);
    expect(gitError.stderr).toContain('fatal: Needed a single revision');
    expect(gitError.message).toBe('fatal: Needed a single revision');
    expect(gitError.args).toEqual(['rev-parse', '--verify', 'no-such-ref']);
  });

  it('rejects when cwd does not exist', async () => {
    await expect(runGit(['status'], { cwd: join(dir, 'missing') })).rejects.toBeInstanceOf(
      GitError,
    );
  });
});

describe('tryRunGit', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'difit-git-exec-')));
    await runGit(['init', '-q', '-b', 'main'], { cwd: dir });
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('returns null on a non-zero exit', async () => {
    expect(await tryRunGit(['rev-parse', '-q', '--verify', 'HEAD^{commit}'], { cwd: dir })).toBe(
      null,
    );
  });

  it('returns stdout on success', async () => {
    expect(await tryRunGit(['rev-parse', '--is-inside-work-tree'], { cwd: dir })).toBe('true');
  });
});
