// Drawing jobs (PLUGINS.md, "Job contract"): reserve in the module, mint a clone token, hand the job to the runner.
// cloneToken and boardKey go into the runner's request body and nowhere else: no log, no error, no response.
import { env, callAs, DbError, log, boardHref, canvasTarget } from '@draw/server';
import { appJwt, installationToken } from './github-api';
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
    job = {
      jobId, kind, repository: repo.fullName,
      ...(pull ? { pull: pull.number, title: pull.title } : {}),
      ...(pull ? { baseSha: pull.baseSha } : sha?.base ? { baseSha: sha.base } : {}),
      headSha: head,
      cloneToken: await appToken(repo.installationId, { repositoryId: repo.repoId }),
      board: linkOf(pull ? pull.boardSlug : repo.boardSlug),
      boardKey: install?.runnerKey ?? '',
      callbackUrl: env.GITHUB_CALLBACK_URL!,
    };
  } catch (e) {
    return failed(jobId, fields, 'This job could not get read access to the repository.', e);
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
    return failed(jobId, fields, 'The runner could not start this job.', e);
  }
  log('info', 'github.job', { ...fields, outcome: 'sent' });
  return 'sent';
}

async function failed(jobId: string, fields: Record<string, unknown>, message: string, error: unknown): Promise<'unreachable'> {
  log('error', 'github.job', { ...fields, outcome: 'unreachable' }, error);
  try {
    await callAs(service(), 'github_job_done', [jobId, 'failed', message]);
  } catch (e) {
    log('error', 'github.job', { ...fields, outcome: 'unrecorded' }, e);
  }
  return 'unreachable';
}
