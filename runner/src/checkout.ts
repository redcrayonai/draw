import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Job } from './runner';

const exec = promisify(execFile);
const PATCH_MAX = 400_000;

/** git's environment: no system or global config, no prompts, a scratch HOME. Never process.env. */
const gitEnvironment = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH, HOME: home, TMPDIR: home, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
});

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
    const git = (args: string[], extra: NodeJS.ProcessEnv = {}) => exec('git', [
      '-c', 'credential.helper=', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', ...args,
    ], { env: { ...gitEnvironment(home), ...extra }, signal, timeout: 120000, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024 });
    const auth: NodeJS.ProcessEnv = local
      ? { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always' }
      : { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraHeader', GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${job.cloneToken}`).toString('base64')}` };
    const shas = [job.headSha, ...(job.baseSha && job.baseSha !== job.headSha ? [job.baseSha] : [])];
    await git(['init', '--bare', '--template=', gitDirectory]);
    // The remote has no credentials; draw's capture reads it to link the board to the code host.
    await git(['--git-dir', gitDirectory, 'remote', 'add', 'origin', `${base.replace(/\/+$/, '')}/${job.repository}.git`]);
    await git(['--git-dir', gitDirectory, 'fetch', '--depth=1', '--no-tags', 'origin', ...shas], auth);
    const { stdout: fetched } = await git(['--git-dir', gitDirectory, 'rev-parse', ...shas.map(sha => `${sha}^{commit}`)]);
    if (fetched.trim().split('\n').join(' ') !== shas.join(' ')) throw new Error('Fetched commits do not match the pinned commits');
    await git(['--git-dir', gitDirectory, 'worktree', 'add', '--detach', dir, job.headSha]);
    if (job.kind === 'main' || !job.baseSha) return { dir, cleanup };
    const { stdout: changed } = await git(['--git-dir', gitDirectory, 'diff', '--no-ext-diff', '--no-textconv', '--name-status', job.baseSha, job.headSha]);
    const { stdout: patch } = await git(['--git-dir', gitDirectory, 'diff', '--no-ext-diff', '--no-textconv', job.baseSha, job.headSha]);
    return { dir, changed: changed.trim(), patch: patch.slice(0, PATCH_MAX), cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/**
 * draw's own capture of the checkout (`capture start`, which reads git metadata and runs nothing from the repository),
 * uploaded to the agent server. Returns the `cap_…` id, or undefined after one `capture.skipped` line: the board is
 * drawn without a capture rather than not at all.
 */
export async function capture(dir: string, mcpUrl: string, options: { command?: string; signal: AbortSignal; log: (line: string) => void }): Promise<string | undefined> {
  const home = await mkdtemp(join(tmpdir(), 'draw-runner-home-'));
  try {
    const { stdout } = await exec(options.command ?? 'draw', ['capture', 'start'], {
      cwd: dir, env: { ...gitEnvironment(home), REDCRAYON_MCP_URL: mcpUrl }, signal: options.signal, timeout: 60000, killSignal: 'SIGKILL',
    });
    const id = stdout.trim();
    if (/^cap_[A-Za-z0-9]{22}$/.test(id)) return id;
    options.log(`capture.skipped the capture command printed no capture id`);
  } catch (error) {
    const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim().split('\n')[0];
    options.log(`capture.skipped ${(stderr || (error instanceof Error ? error.message : String(error))).slice(0, 300)}`);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
  return undefined;
}
