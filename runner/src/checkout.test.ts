import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { capture, checkout } from './checkout';
import type { Job } from './runner';

const exec = promisify(execFile);
const env = { PATH: process.env.PATH, HOME: tmpdir(), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };

/** A repository `owner/repo` under a temp base: a first commit, then one that modifies, adds and deletes. */
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'runner-checkout-test-'));
  const work = join(root, 'work');
  const marker = join(root, 'hook-ran');
  await mkdir(join(work, '.githooks'), { recursive: true });
  const git = async (...args: string[]) => (await exec('git', args, { cwd: work, env })).stdout.trim();
  await git('init', '-q', '-b', 'main');
  const hook = `#!/bin/sh\ntouch ${marker}\n`;
  await writeFile(join(work, '.githooks', 'post-checkout'), hook);
  await chmod(join(work, '.githooks', 'post-checkout'), 0o755);
  await writeFile(join(work, 'keep.txt'), 'one\n');
  await writeFile(join(work, 'gone.txt'), 'bye\n');
  await git('add', '.');
  await git('commit', '-q', '-m', 'one');
  const baseSha = await git('rev-parse', 'HEAD');
  await writeFile(join(work, 'keep.txt'), 'two\n');
  await writeFile(join(work, 'new.txt'), 'hi\n');
  await rm(join(work, 'gone.txt'));
  await git('add', '-A');
  await git('commit', '-q', '-m', 'two');
  const headSha = await git('rev-parse', 'HEAD');
  await mkdir(join(root, 'remote', 'owner'), { recursive: true });
  const bare = join(root, 'remote', 'owner', 'repo.git');
  await exec('git', ['clone', '-q', '--bare', work, bare], { env });
  await exec('git', ['--git-dir', bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true'], { env });
  // A hook in the served repository and one the commit carries: neither may run.
  await mkdir(join(bare, 'hooks'), { recursive: true });
  for (const name of ['post-checkout', 'pre-upload', 'reference-transaction']) { await writeFile(join(bare, 'hooks', name), hook); await chmod(join(bare, 'hooks', name), 0o755); }
  return { root, marker, baseSha, headSha, baseUrl: pathToFileURL(join(root, 'remote')).href };
}

const job = (over: Partial<Job>): Job => ({
  jobId: 'j', kind: 'main', repository: 'owner/repo', headSha: '', cloneToken: 'ghs_secretclonetoken', board: 'https://draw.example/#b=x', boardKey: 'k', callbackUrl: 'https://x', ...over,
});

test('checkout fetches the pinned commits, runs no hook, keeps no token and lists the change', async () => {
  const f = await fixture();
  try {
    const out = await checkout(job({ kind: 'pull', pull: 1, baseSha: f.baseSha, headSha: f.headSha }), AbortSignal.timeout(30000), { baseUrl: f.baseUrl });
    try {
      assert.equal(await readFile(join(out.dir, 'keep.txt'), 'utf8'), 'two\n');
      assert.deepEqual(out.changed?.split('\n').sort(), ['A\tnew.txt', 'D\tgone.txt', 'M\tkeep.txt']);
      assert.match(out.patch ?? '', /^-one$/m);
      await assert.rejects(stat(f.marker), 'no hook ran');
      const remotes = (await exec('git', ['remote', '-v'], { cwd: out.dir, env })).stdout;
      assert.match(remotes, /owner\/repo\.git/);
      const common = (await exec('git', ['rev-parse', '--git-common-dir'], { cwd: out.dir, env })).stdout.trim();
      const config = await readFile(join(out.dir, common, 'config'), 'utf8').catch(() => readFile(join(common, 'config'), 'utf8'));
      for (const text of [remotes, config]) assert.ok(!text.includes('ghs_secretclonetoken') && !text.includes(Buffer.from('x-access-token:ghs_secretclonetoken').toString('base64')));
    } finally { await out.cleanup(); }
    await assert.rejects(stat(out.dir), 'cleanup removes the checkout');
    const main = await checkout(job({ headSha: f.headSha }), AbortSignal.timeout(30000), { baseUrl: f.baseUrl });
    assert.equal(main.changed, undefined);
    await main.cleanup();
    await assert.rejects(checkout(job({ headSha: 'c'.repeat(40) }), AbortSignal.timeout(30000), { baseUrl: f.baseUrl }));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('capture runs the capture command in the checkout and returns the id it prints', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'runner-capture-test-'));
  const fake = join(scratch, 'fake-draw');
  await writeFile(fake, `#!/bin/sh\n[ "$1 $2" = "capture start" ] && [ "$REDCRAYON_MCP_URL" = "https://mcp.example/mcp" ] && [ -z "$RUNNER_MODEL_KEY" ] && echo cap_${'A'.repeat(22)} && exit 0\necho "redcrayon: no" >&2; exit 1\n`);
  await chmod(fake, 0o755);
  const logged: string[] = [];
  process.env.RUNNER_MODEL_KEY = 'model-key';
  try {
    assert.equal(await capture(scratch, 'https://mcp.example/mcp', { command: fake, signal: AbortSignal.timeout(10000), log: line => logged.push(line) }), `cap_${'A'.repeat(22)}`);
    assert.equal(await capture(scratch, 'https://other.example/mcp', { command: fake, signal: AbortSignal.timeout(10000), log: line => logged.push(line) }), undefined);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /^capture\.skipped .*redcrayon: no/);
  } finally { delete process.env.RUNNER_MODEL_KEY; await rm(scratch, { recursive: true, force: true }); }
});
