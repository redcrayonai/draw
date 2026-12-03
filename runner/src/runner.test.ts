import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRunner, validateJob, type Job } from './runner';
import { prompt } from './prompts';
import { draw } from './agent';

const callbackUrl = 'https://dashboard.example/api/plugins/github/callback';
const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const job: Job = {
  jobId: 'j1', kind: 'pull', repository: 'owner/repo', pull: 12, title: 'Add the cache', baseSha: base, headSha: sha,
  cloneToken: 'ghs_secretclonetoken', board: 'https://draw.example/#b=main-board', boardKey: 'rk_secretboardkey', callbackUrl,
};
const tick = () => new Promise<void>(resolve => setTimeout(resolve, 20));

test('validateJob accepts a full pull job and refuses bad ones', () => {
  assert.deepEqual(validateJob(job, callbackUrl), job);
  assert.throws(() => validateJob({ ...job, callbackUrl: 'http://localhost/internal' }, callbackUrl));
  assert.throws(() => validateJob({ ...job, headSha: 'a'.repeat(39) }, callbackUrl));
  assert.throws(() => validateJob({ ...job, pull: undefined }, callbackUrl));
  assert.throws(() => validateJob({ ...job, repository: 'owner/a..b' }, callbackUrl));
  assert.throws(() => validateJob({ ...job, repository: '../repo' }, callbackUrl));
  assert.throws(() => validateJob({ ...job, kind: 'update', baseSha: undefined }, callbackUrl));
  assert.throws(() => validateJob({ ...job, board: 'file:///etc/passwd' }, callbackUrl));
  const { pull: _p, title: _t, baseSha: _b, ...main } = job;
  assert.deepEqual(validateJob({ ...main, kind: 'main' }, callbackUrl), { ...main, kind: 'main' });
});

async function harness(runJob: (job: Job) => Promise<void>, now?: () => number) {
  const callbacks: { auth?: string; body: Record<string, unknown> }[] = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(input), callbackUrl);
    callbacks.push({ auth: (init?.headers as Record<string, string>).authorization, body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 204 });
  }) as typeof fetch;
  const server = createRunner({ secret: 'test-secret', callbackUrl, runJob, fetch: fakeFetch, now });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const post = (body: unknown, token = 'test-secret') => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const close = () => new Promise<void>(resolve => server.close(() => resolve()));
  return { callbacks, post, close };
}

test('createRunner authenticates, queues one job at a time and calls back once', async () => {
  const started: Job[] = [];
  const h = await harness(async request => { started.push(request); });
  try {
    assert.equal((await h.post(job, 'wrong')).status, 401);
    assert.equal((await h.post({ ...job, headSha: 'nope' })).status, 400);
    const response = await h.post(job);
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { jobId: 'j1', status: 'queued' });
    await tick();
    assert.equal(started.length, 1);
    assert.deepEqual(h.callbacks, [{ auth: 'Bearer test-secret', body: { jobId: 'j1', status: 'ready', error: '' } }]);
  } finally { await h.close(); }
});

test('a newer job for the same pull request replaces the queued one; the queue holds 20', async () => {
  let release!: () => void;
  const started: string[] = [];
  const h = await harness(async request => { started.push(request.jobId); if (started.length === 1) await new Promise<void>(resolve => { release = resolve; }); });
  try {
    for (const jobId of ['first', 'second', 'third']) assert.equal((await h.post({ ...job, jobId })).status, 202);
    for (let i = 1; i < 20; i++) assert.equal((await h.post({ ...job, jobId: `other${i}`, pull: 100 + i })).status, 202);
    assert.equal((await h.post({ ...job, jobId: 'overflow', pull: 999 })).status, 503);
    release();
    await tick();
    assert.deepEqual(started.slice(0, 2), ['first', 'third']);
    assert.equal(started.length, 21);
    assert.ok(!h.callbacks.some(c => c.body.jobId === 'second'), 'a replaced job gets no callback');
    assert.equal(h.callbacks.length, 21);
  } finally { await h.close(); }
});

test('an update replaces a queued first draw but keeps it a first draw', async () => {
  let release!: () => void;
  const started: Job[] = [];
  const h = await harness(async request => { started.push(request); if (started.length === 1) await new Promise<void>(resolve => { release = resolve; }); });
  const { pull: _p, title: _t, baseSha: _b, ...main } = job;
  const newer = 'c'.repeat(40);
  try {
    assert.equal((await h.post({ ...main, jobId: 'running', kind: 'main', repository: 'owner/other' })).status, 202);
    assert.equal((await h.post({ ...main, jobId: 'first-draw', kind: 'main' })).status, 202);
    assert.equal((await h.post({ ...main, jobId: 'push', kind: 'update', baseSha: sha, headSha: newer, cloneToken: 'ghs_newer' })).status, 202);
    release();
    await tick();
    assert.deepEqual(started.map(j => j.jobId), ['running', 'push']);
    assert.equal(started[1].kind, 'main');
    assert.equal(started[1].headSha, newer);
    assert.equal(started[1].cloneToken, 'ghs_newer');
    assert.equal(started[1].baseSha, undefined);
    assert.ok(!h.callbacks.some(c => c.body.jobId === 'first-draw'));
  } finally { await h.close(); }
});

test('a job that waited over 45 minutes in the queue is not started and calls back failed', async () => {
  let clock = 0;
  let release!: () => void;
  const started: string[] = [];
  const h = await harness(async request => { started.push(request.jobId); if (started.length === 1) await new Promise<void>(resolve => { release = resolve; }); }, () => clock);
  try {
    assert.equal((await h.post({ ...job, jobId: 'long' })).status, 202);
    assert.equal((await h.post({ ...job, jobId: 'old', pull: 2 })).status, 202);
    clock = 44 * 60_000;
    assert.equal((await h.post({ ...job, jobId: 'fresh', pull: 3 })).status, 202);
    clock = 46 * 60_000;
    release();
    await tick();
    assert.deepEqual(started, ['long', 'fresh']);
    assert.deepEqual(h.callbacks.find(c => c.body.jobId === 'old')?.body, { jobId: 'old', status: 'failed', error: 'This job waited too long for the runner. Try again.' });
    assert.equal(h.callbacks.length, 3);
  } finally { await h.close(); }
});

test('a failed job calls back failed with the job secrets removed', async () => {
  const h = await harness(async request => { throw new Error('x ' + request.cloneToken + ' ' + request.boardKey); });
  try {
    assert.equal((await h.post(job)).status, 202);
    await tick();
    assert.equal(h.callbacks.length, 1);
    const { status, error } = h.callbacks[0].body as { status: string; error: string };
    assert.equal(status, 'failed');
    assert.equal(error.split('[removed]').length - 1, 2);
    assert.ok(!error.includes(job.cloneToken) && !error.includes(job.boardKey));
  } finally { await h.close(); }
});

test('the pull prompt names the colors and quotes the title, never a secret', () => {
  const text = prompt(job, { changed: 'M\tsrc/a.ts', patch: 'diff --git a/src/a.ts b/src/a.ts' });
  for (const word of ['green', 'orange', 'red', 'Add the cache', 'src/a.ts', 'agent:read']) assert.ok(text.includes(word), word);
  for (const kind of ['main', 'pull', 'update'] as const) {
    const each = prompt({ ...job, kind });
    assert.ok(each.includes('agent:read') && !each.includes('source:') && !each.includes('mark_checkpoint'), kind);
  }
  assert.ok(!text.includes(job.cloneToken) && !text.includes(job.boardKey));
  assert.ok(prompt({ ...job, title: 'x'.repeat(500) }).length < prompt(job).length + 220, 'the title is cut at 200 characters');
  assert.ok(!/anthropic|claude|postgres|spacetime|cloudflare/i.test(prompt({ ...job, kind: 'main' }) + text));
});

test('the main prompt brings an already drawn board in line instead of drawing a second copy', () => {
  const text = prompt({ ...job, kind: 'main' });
  for (const words of ['already has nodes', 'in line with this commit', 'second copy']) assert.ok(text.includes(words), words);
});

test('the pull prompt allows for an earlier commit of the same pull request already on the board', () => {
  const text = prompt(job);
  for (const words of ['earlier commit of this pull request', 'no longer changes', 'exactly one note']) assert.ok(text.includes(words), words);
});

test('draw starts the agent with only PATH, HOME and the model key, and rejects on is_error', async () => {
  const scratch = await mkdtemp(join(tmpdir(), 'runner-agent-test-'));
  const fake = join(scratch, 'fake-agent');
  const record = join(scratch, 'record.json');
  await writeFile(fake, `#!/usr/bin/env node
const stdin = require('fs').readFileSync(0, 'utf8');
require('fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify({ env: process.env, argv: process.argv.slice(2), cwd: process.cwd(), stdin }));
process.stdout.write(JSON.stringify({ type: 'result', is_error: stdin === 'fail-me' }));
`);
  await chmod(fake, 0o755);
  const proxy = { url: 'http://127.0.0.1:1/', token: 'proxy-token' };
  try {
    await draw({ dir: scratch, prompt: 'draw it', proxy, signal: AbortSignal.timeout(10000), command: fake, modelKey: 'model-key', maxUsd: 3, model: 'some-model' });
    const seen = JSON.parse(await readFile(record, 'utf8')) as { env: Record<string, string>; argv: string[]; cwd: string; stdin: string };
    assert.deepEqual(Object.keys(seen.env).filter(k => !['PWD', 'SHLVL', '_', '__CF_USER_TEXT_ENCODING'].includes(k)).sort(), ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_AUTOUPDATER', 'HOME', 'PATH']);
    assert.equal(seen.env.DISABLE_AUTOUPDATER, '1');
    assert.equal(seen.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
    assert.equal(seen.env.ANTHROPIC_API_KEY, 'model-key');
    assert.notEqual(seen.env.HOME, process.env.HOME);
    assert.deepEqual(seen.argv.slice(0, 3), ['-p', '--setting-sources', ''], 'no setting source: the repository settings never load');
    assert.equal(seen.stdin, 'draw it');
    assert.ok(!seen.argv.includes('draw it'), 'the prompt is not on argv');
    const dir = await realpath(scratch);
    const allowed = seen.argv.slice(seen.argv.indexOf('--allowedTools') + 1, seen.argv.indexOf('--disallowedTools'));
    assert.deepEqual(allowed, [`Read(/${dir}/**)`, 'mcp__draw']);
    assert.ok(allowed[0].startsWith('Read(//'), 'an absolute rule');
    assert.ok(!seen.argv.includes('Read') && !seen.argv.includes('Grep') && !seen.argv.includes('Glob'), 'no bare file tool is allowed');
    for (const rule of ['Read(//proc/**)', 'Read(//etc/**)', 'Read(//home/**)', 'Read(//root/**)']) assert.ok(seen.argv.includes(rule), rule);
    assert.equal(seen.cwd, dir);
    for (const flag of ['--strict-mcp-config', '--permission-mode', 'dontAsk', 'mcp__draw', '--max-budget-usd', '3', '--model', 'some-model']) assert.ok(seen.argv.includes(flag), flag);
    const config = JSON.parse(seen.argv[seen.argv.indexOf('--mcp-config') + 1]);
    assert.deepEqual(config.mcpServers.draw, { type: 'http', url: proxy.url, headers: { Authorization: 'Bearer proxy-token' } });
    const big = `review this\n${'+'.repeat(200_000)}\n`;
    await draw({ dir: scratch, prompt: big, proxy, signal: AbortSignal.timeout(10000), command: fake, modelKey: 'k', maxUsd: 1 });
    const large = JSON.parse(await readFile(record, 'utf8')) as { argv: string[]; stdin: string };
    assert.equal(large.stdin, big, 'a 200 KB prompt arrives whole on stdin');
    assert.ok(large.argv.every(a => a.length < 100_000), 'no argv string near the Linux limit');
    await assert.rejects(draw({ dir: scratch, prompt: 'fail-me', proxy, signal: AbortSignal.timeout(10000), command: fake, modelKey: 'k', maxUsd: 1 }));
  } finally { await rm(scratch, { recursive: true, force: true }); }
});
