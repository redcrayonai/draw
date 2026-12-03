import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Job } from './runner';

const exec = promisify(execFile);
const PATCH_MAX = 400_000;
const CHANGED_MAX = 2_000;

/** git's environment: no system or global config, no prompts, a scratch HOME. Never process.env. */
const gitEnvironment = (home: string, config: [string, string][]): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_COUNT: String(config.length), ...Object.fromEntries(config.flatMap(([key, value], i) => [[`GIT_CONFIG_KEY_${i}`, key], [`GIT_CONFIG_VALUE_${i}`, value]])),
});
// A repository's symlinks check out as plain files, so no read through the worktree can leave it.
const NO_SYMLINKS: [string, string] = ['core.symlinks', 'false'];

/**
 * The job's commits in a detached worktree, as importPublicCommit in importer/src/import-runner.ts.
 * The token reaches git through GIT_CONFIG_* on the fetch only: never in the remote URL, on disk or on argv.
 * `baseUrl` is for tests only (a file: URL with the repositories under it).
 */
export async function checkout(job: Job, signal: AbortSignal, options: { baseUrl?: string } = {}): Promise<{ dir: string; changed?: string; patch?: string; cleanup: () => Promise<void> }> {
  const temporary = await mkdtemp(join(tmpdir(), 'draw-runner-'));
  const cleanup = () => rm(temporary, { recursive: true, force: true });
  try {
    const gitDirectory = join(temporary, 'repository.git');
    const dir = join(temporary, 'worktree');
    const home = join(temporary, 'home');
    await mkdir(home);
    const base = options.baseUrl ?? 'https://github.com';
    const local = new URL(base).protocol === 'file:';
    const git = (args: string[], extra: [string, string][] = []) => exec('git', [
      '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...args,
    ], { env: gitEnvironment(home, [NO_SYMLINKS, ...extra]), signal, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
    const auth: [string, string][] = [local
      ? ['protocol.file.allow', 'always']
      : ['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${job.cloneToken}`).toString('base64')}`]];
    const shas = [job.headSha, ...(job.baseSha && job.baseSha !== job.headSha ? [job.baseSha] : [])];
    await git(['init', '--bare', '--template=', gitDirectory]);
    // The remote URL never carries credentials.
    await git(['--git-dir', gitDirectory, 'remote', 'add', 'origin', `${base.replace(/\/+$/, '')}/${job.repository}.git`]);
    await git(['--git-dir', gitDirectory, 'fetch', '--depth=1', '--no-tags', 'origin', ...shas], auth);
    const { stdout: fetched } = await git(['--git-dir', gitDirectory, 'rev-parse', ...shas.map(sha => `${sha}^{commit}`)]);
    if (fetched.trim().split('\n').join(' ') !== shas.join(' ')) throw new Error('Fetched commits do not match the pinned commits');
    await git(['--git-dir', gitDirectory, 'worktree', 'add', '--detach', dir, job.headSha]);
    if (job.kind === 'main' || !job.baseSha) return { dir, cleanup };
    const { stdout: changed } = await git(['--git-dir', gitDirectory, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', job.baseSha, job.headSha]);
    const { stdout: patch } = await git(['--git-dir', gitDirectory, 'diff', '--no-ext-diff', '--no-textconv', job.baseSha, job.headSha]);
    const lines = changed.trim().split('\n');
    const listed = lines.length > CHANGED_MAX ? [...lines.slice(0, CHANGED_MAX), `… and ${lines.length - CHANGED_MAX} more files`] : lines;
    return { dir, changed: listed.join('\n'), patch: patch.slice(0, PATCH_MAX), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
