// Drawing jobs (PLUGINS.md, "Job contract"): reserve in the module, mint a clone token, hand the job to the runner.
// cloneToken and boardKey go into the runner's request body and nowhere else: no log, no error, no response.
import { env, callAs, DbError, log, boardHref, canvasTarget } from '@draw/server';
import { appJwt, installationToken, mergeBase, upsertComment } from './github-api';
import { installIn, type Pull, type Repo } from './state';

export type Job = { jobId: string; kind: 'main' | 'pull' | 'update'; repository: string; pull?: number; title?: string;
  baseSha?: string; headSha: string; cloneToken: string; board: string; boardKey: string; callbackUrl: string };

export const service = () => env.SPACETIMEDB_SERVICE_TOKEN!;
/** A refusal of the module's rules (plugin off, limit, unknown row): the event is dropped, not retried. */
export const isRule = (e: unknown): e is DbError => e instanceof DbError && e.status === 530 && e.message.includes('github rule:');
export const appToken = async (installationId: bigint, scope: { repositoryId?: bigint; write?: boolean }) =>
  installationToken(await appJwt(env.GITHUB_APP_ID!, env.GITHUB_APP_PRIVATE_KEY!), installationId, scope);
export const linkOf = (slug: string) => boardHref({ ...canvasTarget(), slug, db: env.SPACETIMEDB_DB! });

/**
 * Sends one job. A module refusal other than the daily limit is thrown (a pull request without a board
 * among them), so callers log it; nothing reaches the runner without a reservation.
 */
export async function send(kind: Job['kind'], repo: Repo, pull?: Pull, sha?: { base?: string; head: string }): Promise<'sent' | 'limited' | 'unreachable'> {
  const jobId = crypto.randomUUID();
  const head = pull ? pull.headSha : sha!.head;
  const fields = { jobId, kind, repoId: String(repo.repoId), ...(pull ? { pull: pull.number } : {}) };
  try {
    await callAs(service(), 'github_reserve_job', [kind, repo.repoId, pull?.number ?? 0, jobId, head]);
  } catch (e) {
    if (!isRule(e) || !e.message.includes('daily limit')) throw e;
    log('warn', 'github.job', { ...fields, outcome: 'limited' });
    return 'limited';
  }
  let job: Job;
  try {
    const install = await installIn(repo.workspaceId);
    const cloneToken = await appToken(repo.installationId, { repositoryId: repo.repoId });
    // A pull request is colored against the commit it branched from, not the base branch's tip.
    const base = pull ? await mergeBase(cloneToken, repo.fullName, pull.baseSha, head) : sha?.base;
    job = {
      jobId, kind, repository: repo.fullName,
      ...(pull ? { pull: pull.number, title: pull.title } : {}),
      ...(base ? { baseSha: base } : {}),
      headSha: head,
      cloneToken,
      board: linkOf(pull ? pull.boardSlug : repo.boardSlug),
      boardKey: install?.runnerKey ?? '',
      callbackUrl: env.GITHUB_CALLBACK_URL!,
    };
  } catch (e) {
    return failed(jobId, fields, 'This job could not get read access to the repository.', e, repo, pull);
  }
  try {
    const response = await fetch(env.GITHUB_RUNNER_URL!, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.GITHUB_RUNNER_SECRET}`, 'content-type': 'application/json' },
      body: JSON.stringify(job),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.status !== 202) throw new Error(`the runner answered ${response.status}`);
  } catch (e) {
    return failed(jobId, fields, 'The runner could not start this job.', e, repo, pull);
  }
  log('info', 'github.job', { ...fields, outcome: 'sent' });
  return 'sent';
}

async function failed(jobId: string, fields: Record<string, unknown>, message: string, error: unknown, repo: Repo, pull?: Pull): Promise<'unreachable'> {
  log('error', 'github.job', { ...fields, outcome: 'unreachable' }, error);
  try {
    await callAs(service(), 'github_job_done', [jobId, 'failed', message]);
  } catch (e) {
    log('error', 'github.job', { ...fields, outcome: 'unrecorded' }, e);
    return 'unreachable';
  }
  // A failed pull job says so on its pull request, as a failed callback does.
  if (pull) await comment(repo, pull, 'failed').catch((e) => log('warn', 'github.job', { ...fields, outcome: 'uncommented' }, e));
  return 'unreachable';
}

/** One comment per pull request, edited in place. */
export async function comment(repo: Repo, pull: Pull, status: 'ready' | 'failed') {
  const line = pull.boardSlug ? `**Board of this pull request:** ${linkOf(pull.boardSlug)}` : '';
  const text = status === 'ready'
    ? `${line}\n\nGreen is added, orange is changed, red is removed.`
    : `The board for this pull request could not be drawn. The next push tries again.${line ? `\n\n${line}` : ''}`;
  const token = await appToken(repo.installationId, { repositoryId: repo.repoId, write: true });
  const id = await upsertComment(token, repo.fullName, pull.number, pull.commentId, text);
  if (id !== pull.commentId) await callAs(service(), 'github_set_comment', [pull.id, id]);
}
