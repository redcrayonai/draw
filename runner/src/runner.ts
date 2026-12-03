/**
 * The drawing runner: takes a job from the github plugin over HTTP, checks out the
 * repository at a pinned commit, has a headless agent draw the board through a
 * per-job tool proxy, and calls back. Nothing from the repository is ever run.
 */
import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { draw } from './agent';
import { checkout } from './checkout';
import { prompt } from './prompts';
import { startProxy } from './proxy';

export interface Job { jobId: string; kind: 'main' | 'pull' | 'update'; repository: string; pull?: number; title?: string;
  baseSha?: string; headSha: string; cloneToken: string; board: string; boardKey: string; callbackUrl: string }

/** The runner's settings, read when used so tests and the process see the same values. */
export const settings = () => ({
  mcpUrl: process.env.RUNNER_MCP_URL ?? '',
  modelKey: process.env.RUNNER_MODEL_KEY ?? '',
  model: process.env.RUNNER_MODEL || undefined,
  maxUsd: Number(process.env.RUNNER_MAX_USD || 10),
  jobMinutes: Number(process.env.RUNNER_JOB_MINUTES || 20),
});

/** Every callback error and log line passes through here: the job's secrets, the proxy token and the model key never leave. */
export function redact(text: string, secrets: (string | undefined)[]): string {
  for (const secret of [...secrets, settings().modelKey]) if (secret) text = text.split(secret).join('[removed]');
  return text;
}

/** One `area.event …` line on stdout. */
export function log(line: string, secrets: (string | undefined)[] = []): void {
  console.log(redact(line, secrets));
}

const SHA = /^[a-f0-9]{40}$/;
const SECRET = /^[\x21-\x7e]{1,4096}$/;

export function validateJob(value: unknown, callbackUrl: string): Job {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('A job must be an object');
  const j = value as Record<string, unknown>;
  if (typeof j.jobId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(j.jobId)) throw new Error('Invalid jobId');
  if (j.kind !== 'main' && j.kind !== 'pull' && j.kind !== 'update') throw new Error('kind must be main, pull or update');
  if (typeof j.repository !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(j.repository) || j.repository.includes('..')) throw new Error('repository must be owner/name');
  if (typeof j.headSha !== 'string' || !SHA.test(j.headSha)) throw new Error('headSha must be a 40-character commit');
  if (j.baseSha !== undefined && (typeof j.baseSha !== 'string' || !SHA.test(j.baseSha))) throw new Error('baseSha must be a 40-character commit');
  if (j.kind !== 'main' && j.baseSha === undefined) throw new Error(`a ${j.kind} job needs baseSha`);
  if (j.kind === 'pull' ? !(Number.isInteger(j.pull) && Number(j.pull) >= 1 && Number(j.pull) <= 2 ** 31) : j.pull !== undefined) throw new Error('pull must be a pull request number, on pull jobs only');
  if (j.title !== undefined && (j.kind !== 'pull' || typeof j.title !== 'string' || j.title.length > 1024)) throw new Error('title is a pull request title, on pull jobs only');
  if (typeof j.cloneToken !== 'string' || !SECRET.test(j.cloneToken)) throw new Error('Invalid cloneToken');
  if (typeof j.boardKey !== 'string' || !SECRET.test(j.boardKey)) throw new Error('Invalid boardKey');
  let board: URL;
  try { board = new URL(String(j.board)); } catch { throw new Error('board must be a board link'); }
  if (!['http:', 'https:'].includes(board.protocol) || board.username || board.password) throw new Error('board must be an http(s) board link');
  if (j.callbackUrl !== callbackUrl) throw new Error('callbackUrl must match the configured GITHUB_CALLBACK_URL');
  const job: Job = { jobId: j.jobId, kind: j.kind, repository: j.repository, headSha: j.headSha, cloneToken: j.cloneToken, board: String(j.board), boardKey: j.boardKey, callbackUrl };
  if (j.kind === 'pull') job.pull = Number(j.pull);
  if (j.title !== undefined) job.title = j.title as string;
  if (j.baseSha !== undefined) job.baseSha = j.baseSha as string;
  // Same key order as the contract, so a valid job round-trips unchanged.
  const order: (keyof Job)[] = ['jobId', 'kind', 'repository', 'pull', 'title', 'baseSha', 'headSha', 'cloneToken', 'board', 'boardKey', 'callbackUrl'];
  return Object.fromEntries(order.filter(k => job[k] !== undefined).map(k => [k, job[k]])) as unknown as Job;
}

/** checkout → proxy → agent; the proxy and the checkout are always removed. */
export async function runJob(job: Job): Promise<void> {
  const s = settings();
  const signal = AbortSignal.timeout(s.jobMinutes * 60_000);
  const work = await checkout(job, signal);
  let proxy: Awaited<ReturnType<typeof startProxy>> | undefined;
  try {
    proxy = await startProxy({ mcpUrl: s.mcpUrl, boardKey: job.boardKey, board: job.board });
    const diff = work.changed === undefined ? undefined : { changed: work.changed, patch: work.patch ?? '' };
    await draw({ dir: work.dir, prompt: prompt(job, diff), proxy, signal });
  } catch (error) {
    throw new Error(redact(message(error), [proxy?.token]));
  } finally {
    await proxy?.close().catch(() => {});
    await work.cleanup();
  }
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

async function readBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 64 * 1024) throw new Error('Request exceeds 64 KiB');
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const firstDraw = ({ baseSha: _base, ...job }: Job): Job => ({ ...job, kind: 'main' });
const queueKey = (job: Job) => `${job.repository}#${job.kind === 'pull' ? job.pull : 'main'}`;
// shortcut: the clone token is minted when the job is sent, not when it starts, and lasts under an hour; a job queued longer is
// refused. Upgrade to a token route the runner calls when a job starts if queues grow past that.
const MAX_WAIT_MS = 45 * 60_000;

export function createRunner(config: { secret: string; callbackUrl: string; runJob?: (job: Job) => Promise<void>; fetch?: typeof fetch; now?: () => number }): Server {
  if (!config.secret) throw new Error('GITHUB_RUNNER_SECRET is required');
  const callback = new URL(config.callbackUrl);
  if (!['http:', 'https:'].includes(callback.protocol) || callback.username || callback.password) throw new Error('GITHUB_CALLBACK_URL must be an HTTP(S) URL without credentials');
  const run = config.runJob ?? runJob;
  const request = config.fetch ?? fetch;
  const now = config.now ?? Date.now;
  const queued: { job: Job; at: number }[] = [];
  let running = false;

  const finish = async (job: Job, error?: unknown) => {
    const secrets = [job.cloneToken, job.boardKey];
    const body = { jobId: job.jobId, status: error === undefined ? 'ready' : 'failed', error: error === undefined ? '' : redact(message(error), secrets).slice(0, 2000) };
    log(`runner.job ${job.jobId} ${job.kind} ${job.repository} ${body.status}${body.error ? `: ${body.error}` : ''}`, secrets);
    try {
      const response = await request(config.callbackUrl, {
        method: 'POST', headers: { authorization: `Bearer ${config.secret}`, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(15000), redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch (e) { log(`runner.callback ${job.jobId} failed: ${message(e)}`, secrets); }
  };

  // shortcut: one job at a time per runner; run more runners (each with its own queue) if throughput requires it.
  const pump = async () => {
    if (running) return;
    running = true;
    for (let next = queued.shift(); next; next = queued.shift()) {
      const { job, at } = next;
      if (now() - at > MAX_WAIT_MS) { await finish(job, new Error('This job waited too long for the runner. Try again.')); continue; }
      let failure: unknown;
      try { await run(job); } catch (error) { failure = error ?? new Error('job failed'); }
      await finish(job, failure);
    }
    running = false;
  };

  return createServer((req, res) => {
    const send = (status: number, body: unknown) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    void (async () => {
      if (req.method !== 'POST' || req.url !== '/') { send(404, { error: 'Not found' }); return; }
      const expected = Buffer.from(`Bearer ${config.secret}`);
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) { send(401, { error: 'Unauthorized' }); return; }
      let job: Job;
      try { job = validateJob(await readBody(req), config.callbackUrl); }
      catch (error) { send(400, { error: message(error).slice(0, 200) }); return; }
      const same = queued.findIndex(q => queueKey(q.job) === queueKey(job));
      // The older queued job is dropped and gets no callback; a first draw still waiting stays a first draw, at the newer commit.
      // The newer job carries a fresh clone token, so its wait starts now.
      if (same >= 0) queued[same] = { job: queued[same].job.kind === 'main' && job.kind === 'update' ? firstDraw(job) : job, at: now() };
      else if (queued.length >= 20) { send(503, { error: 'The runner queue is full; retry later' }); return; }
      else queued.push({ job, at: now() });
      send(202, { jobId: job.jobId, status: 'queued' });
      void pump();
    })().catch(error => { if (!res.headersSent) send(500, { error: message(error).slice(0, 200) }); else res.end(); });
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const secret = process.env.GITHUB_RUNNER_SECRET;
  const callbackUrl = process.env.GITHUB_CALLBACK_URL;
  const s = settings();
  if (!secret || !callbackUrl || !s.mcpUrl || !s.modelKey) throw new Error('GITHUB_RUNNER_SECRET, GITHUB_CALLBACK_URL, RUNNER_MCP_URL and RUNNER_MODEL_KEY are required');
  if (!(s.maxUsd > 0) || !(s.jobMinutes > 0)) throw new Error('RUNNER_MAX_USD and RUNNER_JOB_MINUTES must be positive numbers');
  const port = Number(process.env.PORT ?? 8788);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  createRunner({ secret, callbackUrl }).listen(port, () => log(`runner.start listening on port ${port}`));
}
