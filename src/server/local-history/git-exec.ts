import { execFile } from 'node:child_process';

/**
 * Environment variables that an outer git process (for example a git hook that
 * runs Claude Code, which runs `difit snapshot --hook`) can leak into ours. Any
 * of them would make our commands operate on the wrong index or repository.
 */
const SANITIZED_ENV_KEYS = [
  'GIT_INDEX_FILE',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_PREFIX',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
] as const;

const MAX_BUFFER = 256 * 1024 * 1024;

export interface RunGitOptions {
  cwd: string;
  /** Overrides applied after sanitising; `undefined` removes a variable. */
  env?: Record<string, string | undefined>;
  /** Written to the child's stdin, which is then closed. */
  input?: string;
  /** Trim surrounding whitespace from stdout (default true). Disable for `-z` output. */
  trim?: boolean;
}

export class GitError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;
  readonly exitCode: number | null;

  constructor(args: readonly string[], stderr: string, exitCode: number | null, cause?: unknown) {
    const firstLine = stderr.trim().split('\n')[0] ?? '';
    super(firstLine || `git ${args[0] ?? ''} failed with exit code ${String(exitCode)}`, {
      cause,
    });
    this.name = 'GitError';
    this.args = args;
    this.stderr = stderr;
    this.exitCode = exitCode;
  }
}

export function buildGitEnv(
  overrides: Record<string, string | undefined> = {},
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const key of SANITIZED_ENV_KEYS) {
    delete env[key];
  }
  // English messages, so callers can match stderr ("reference already exists", …).
  env.LC_ALL = 'C';
  // Never block on a credential or passphrase prompt.
  env.GIT_TERMINAL_PROMPT = '0';
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

/** Runs git with an argv array (never a shell) and returns its stdout. */
export function runGit(args: readonly string[], options: RunGitOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        cwd: options.cwd,
        env: buildGitEnv(options.env),
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number' ? error.code : null;
          reject(new GitError(args, stderr || error.message, code, error));
          return;
        }
        resolve(options.trim === false ? stdout : stdout.trim());
      },
    );
    if (child.stdin) {
      // Ignore EPIPE when git exits before reading all of its input.
      child.stdin.on('error', () => {});
      child.stdin.end(options.input ?? '');
    }
  });
}

/** Like `runGit`, but resolves to `null` when git exits with a non-zero status. */
export async function tryRunGit(
  args: readonly string[],
  options: RunGitOptions,
): Promise<string | null> {
  try {
    return await runGit(args, options);
  } catch (error) {
    if (error instanceof GitError && error.exitCode !== null) {
      return null;
    }
    throw error;
  }
}
