import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { checkout } from './checkout';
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
  await symlink('/etc/hosts', join(work, 'hosts-link'));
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
      assert.deepEqual(out.changed?.split('\n').sort(), ['A\thosts-link', 'A\tnew.txt', 'D\tgone.txt', 'M\tkeep.txt']);
      assert.match(out.patch ?? '', /^-one$/m);
      await assert.rejects(stat(f.marker), 'no hook ran');
      assert.ok(!(await lstat(join(out.dir, 'hosts-link'))).isSymbolicLink(), 'a symlink checks out as a plain file');
      assert.equal(await readFile(join(out.dir, 'hosts-link'), 'utf8'), '/etc/hosts');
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

test('the changed list stops at 2,000 lines and says how many more', async () => {
  const root = await mkdtemp(join(tmpdir(), 'runner-checkout-many-'));
  const work = join(root, 'work');
  await mkdir(work, { recursive: true });
  const git = async (...args: string[]) => (await exec('git', args, { cwd: work, env })).stdout.trim();
  try {
    await git('init', '-q', '-b', 'main');
    await writeFile(join(work, 'a.txt'), 'a\n');
    await git('add', '.');
    await git('commit', '-q', '-m', 'one');
    const baseSha = await git('rev-parse', 'HEAD');
    await mkdir(join(work, 'many'));
    await Promise.all(Array.from({ length: 2005 }, (_, i) => writeFile(join(work, 'many', `f${i}.txt`), `${i}\n`)));
    await git('add', '.');
    await git('commit', '-q', '-m', 'two');
    const headSha = await git('rev-parse', 'HEAD');
    await mkdir(join(root, 'remote', 'owner'), { recursive: true });
    const bare = join(root, 'remote', 'owner', 'repo.git');
    await exec('git', ['clone', '-q', '--bare', work, bare], { env });
    await exec('git', ['--git-dir', bare, 'config', 'uploadpack.allowAnySHA1InWant', 'true'], { env });
    const out = await checkout(job({ kind: 'update', baseSha, headSha }), AbortSignal.timeout(60000), { baseUrl: pathToFileURL(join(root, 'remote')).href });
    try {
      const lines = out.changed!.split('\n');
      assert.equal(lines.length, 2001);
      assert.equal(lines[2000], '… and 5 more files');
    } finally { await out.cleanup(); }
  } finally { await rm(root, { recursive: true, force: true }); }
});
