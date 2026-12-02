// GitHub plugin, server side (PLUGINS.md, "## GitHub"): connect a workspace, receive the code host's
// deliveries, send drawing jobs and take the runner's callback. The module part decides what may change.
import { json, bearer, fail, env, callAs, sqlAs, DbError, log, notConfigured, type PluginRequest } from '@draw/server';
import { headOf, installationRepos, upsertComment, userSeesInstallation, verifySignature } from './github-api';
import { appToken, isRule, linkOf, send, service } from './jobs';
import { installByNonce, installIn, jobOf, JOB_ID, NONCE, pullOf, repoOf, waitingPulls, type Pull, type Repo } from './state';

const SETTINGS = ['GITHUB_APP_ID', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_APP_SLUG', 'GITHUB_APP_CLIENT_ID',
  'GITHUB_APP_CLIENT_SECRET', 'GITHUB_RUNNER_URL', 'GITHUB_RUNNER_SECRET', 'GITHUB_CALLBACK_URL', 'SPACETIMEDB_SERVICE_TOKEN'];
export const configured = () => SETTINGS.every((k) => Boolean(env[k]?.trim()));

const NAME = 'GitHub plugin';
const CAP = 5 * 1024 * 1024;
const STALE_MICROS = 30n * 60_000_000n;
const OPENS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);
const isId = (s: unknown): s is string => typeof s === 'string' && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= 18446744073709551615n;
const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const sha256 = async (text: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
const ok = () => json({ ok: true });

export async function handle(event: PluginRequest): Promise<Response> {
  const unset = notConfigured('UNAVAILABLE: this server is not set up for GitHub. Ask whoever runs it.', ['SPACETIMEDB_URL', 'SPACETIMEDB_DB']);
  if (unset) return unset;
  switch (`${event.request.method} ${event.path.join('/')}`) {
    case 'POST connect': return connect(event);
    case 'GET setup': return setup(event);
    case 'POST webhook': return webhook(event);
    case 'POST callback': return callback(event);
    case 'POST retry': return retry(event);
  }
  return fail(404, 'REJECTED: no such plugin action.');
}

/** A route acting as the signed-in person: a refusal as REJECTED, anything else as unavailable. */
function failure(e: unknown, event: string): Response {
  if (e instanceof DbError && e.status === 530) return fail(403, `REJECTED: ${e.message}`);
  if (e instanceof DbError && e.status === 401) return fail(401, 'REJECTED: your session expired. Reload the page or sign in again.');
  log('error', event, { outcome: 'failed' }, e);
  return fail(503, 'UNAVAILABLE: the board server or GitHub is not answering. Nothing was sent; try again shortly.');
}

/** The runner's workspace key, made exactly as web/src/lib/service-keys.ts makes one (plugins cannot import it). */
async function newKey() {
  const keyId = hex(crypto.getRandomValues(new Uint8Array(16)));
  const token = `rcak_${keyId}_${hex(crypto.getRandomValues(new Uint8Array(32)))}`;
  return { keyId, keyHash: hex(await sha256(token)), token };
}

// The state also lives in the browser that pressed Connect: a link passed to someone else cannot attach their installation.
const COOKIE = 'github_connect';
const stateCookie = (value: string, maxAge: number, url: URL) =>
  `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/api/plugins/github/setup; Max-Age=${maxAge}${url.protocol === 'https:' ? '; Secure' : ''}`;
const cookieOf = (request: Request) =>
  request.headers.get('cookie')?.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';

/** Connect, as the owner or admin: a service account and key for the runner (once per workspace), then the install link. */
async function connect({ request, url }: PluginRequest) {
  const token = bearer(request);
  if (!token) return fail(401, 'REJECTED: sign in again; this request had no session token.');
  const body = await request.json().catch(() => null);
  if (!isId(body?.workspaceId)) return fail(400, 'REJECTED: send workspaceId as a decimal workspace id.');
  const workspaceId = BigInt(body.workspaceId);
  try {
    const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
    const old = await installIn(workspaceId);
    // First as a check of the caller's role and the plugin switch (it keeps a stored key): nothing is created before it passes.
    await callAs(token, 'github_begin_connect', [workspaceId, old?.serviceAccountId ?? 0n, '', nonce]);
    if (!old?.runnerKey) {
      await callAs(token, 'create_workspace_service_account', [workspaceId, NAME, 'editor', true, []]);
      const ids = (await sqlAs(token, `SELECT * FROM my_workspace_service_accounts WHERE workspace_id = ${workspaceId}`))
        .filter((r) => r.name === NAME).map((r) => BigInt(r.id as number));
      if (!ids.length) throw new Error('the new service account is not listed');
      const serviceAccountId = ids.reduce((a, b) => (b > a ? b : a)); // the newest
      const key = await newKey();
      await callAs(token, 'create_workspace_api_key', [serviceAccountId, key.keyId, key.keyHash, NAME, 'editor', true, [], { none: [] }]);
      await callAs(token, 'github_begin_connect', [workspaceId, serviceAccountId, key.token, nonce]);
    }
    return json(
      { installUrl: `https://github.com/apps/${encodeURIComponent(env.GITHUB_APP_SLUG!)}/installations/new?state=${nonce}` },
      { headers: { 'set-cookie': stateCookie(nonce, 3600, url) } },
    );
  } catch (e) {
    return failure(e, 'github.setup');
  }
}

/**
 * The browser's return from the install, with no session: the stored nonce names the workspace, and the
 * person's code-host account must see the installation. Only then does the service change anything.
 */
async function setup({ request, url }: PluginRequest) {
  const page = (outcome: string, workspaceId?: bigint) => new Response(null, {
    status: 303,
    headers: {
      location: `/workspaces/plugins?${workspaceId === undefined ? '' : `workspace=${workspaceId}&`}github=${outcome}`,
      'set-cookie': stateCookie('', 0, url),
    },
  });
  const id = url.searchParams.get('installation_id'), code = url.searchParams.get('code'), state = url.searchParams.get('state') ?? '';
  if (!isId(id) || !code || !NONCE.test(state)) return page('refused');
  if (!(await sameSecret(cookieOf(request), state))) {
    log('warn', 'github.setup', { outcome: 'refused', reason: 'cookie' });
    return page('refused');
  }
  const installationId = BigInt(id);
  let workspaceId: bigint | undefined;
  try {
    const install = await installByNonce(state);
    if (!install) return page('expired');
    workspaceId = install.workspaceId;
    const fields = { workspaceId: String(workspaceId), installationId: id };
    const seen = await userSeesInstallation(env.GITHUB_APP_CLIENT_ID!, env.GITHUB_APP_CLIENT_SECRET!, code, installationId).catch((e) => {
      log('warn', 'github.setup', { ...fields, outcome: 'unchecked' }, e);
      return false;
    });
    if (!seen) {
      log('warn', 'github.setup', { ...fields, outcome: 'refused' });
      return page('refused', workspaceId);
    }
    const token = await appToken(installationId, {});
    const repos = await installationRepos(token);
    try {
      await callAs(service(), 'github_complete_install', [state, installationId, repos[0]?.account ?? '']);
    } catch (e) {
      if (!isRule(e)) throw e;
      log('warn', 'github.setup', { ...fields, outcome: 'refused' }, e);
      return page(e.message.includes('expired') ? 'expired' : 'refused', workspaceId);
    }
    await addRepos(installationId, token, repos, 'github.setup');
    log('info', 'github.setup', { ...fields, repos: repos.length, outcome: 'connected' });
    return page('connected', workspaceId);
  } catch (e) {
    log('error', 'github.setup', { outcome: 'failed' }, e);
    return page('unavailable', workspaceId);
  }
}

/** Each repository gets its row and board; a new or re-added one (drawing, no job out) gets its main job. */
async function addRepos(installationId: bigint, token: string, repos: { id: bigint; fullName: string; defaultBranch: string }[], event: string) {
  for (const r of repos) {
    try {
      await callAs(service(), 'github_add_repo', [installationId, r.id, r.fullName, r.defaultBranch]);
      const repo = await repoOf(r.id);
      if (!repo || repo.status !== 'drawing' || repo.jobId) continue;
      await send('main', repo, undefined, { head: await headOf(token, r.fullName, r.defaultBranch) });
    } catch (e) {
      log('warn', event, { repoId: String(r.id), outcome: isRule(e) ? 'refused' : 'failed' }, e);
    }
  }
}

/** Deliveries: verified before anything else, then 200 whatever was done (a refusal or failure is logged). */
async function webhook({ request }: PluginRequest) {
  const tooLarge = () => fail(413, 'REJECTED: a delivery is at most 5 MiB.');
  if (Number(request.headers.get('content-length') ?? 0) > CAP) return tooLarge();
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.length > CAP) return tooLarge();
  if (!(await verifySignature(env.GITHUB_WEBHOOK_SECRET!, body, request.headers.get('x-hub-signature-256')))) {
    return fail(401, 'REJECTED: the delivery signature does not match.');
  }
  const name = request.headers.get('x-github-event') ?? '';
  let payload: any;
  try {
    payload = JSON.parse(new TextDecoder().decode(body));
    log('info', 'github.webhook', { delivery: name, action: payload?.action, outcome: await delivered(name, payload) });
  } catch (e) {
    log(isRule(e) ? 'info' : 'error', 'github.webhook', { delivery: name, action: payload?.action, outcome: isRule(e) ? 'refused' : 'failed' }, e);
  }
  return ok();
}

async function delivered(name: string, p: any): Promise<string> {
  if (name === 'installation') {
    if (p.action !== 'deleted') return 'ignored';
    await callAs(service(), 'github_uninstall', [BigInt(p.installation.id)]);
    return 'uninstalled';
  }
  if (name === 'installation_repositories') {
    const installationId = BigInt(p.installation.id);
    for (const r of p.repositories_removed ?? []) await callAs(service(), 'github_remove_repo', [BigInt(r.id)]);
    const added = new Set((p.repositories_added ?? []).map((r: { id: number }) => String(r.id)));
    if (added.size) {
      // The delivery lacks each repository's default branch; the installation's list has it.
      const token = await appToken(installationId, {});
      await addRepos(installationId, token, (await installationRepos(token)).filter((r) => added.has(String(r.id))), 'github.webhook');
    }
    return 'repositories';
  }
  if (name !== 'pull_request' && name !== 'push') return 'ignored';
  const repo = p.repository?.id === undefined ? undefined : await repoOf(BigInt(p.repository.id));
  if (!repo || repo.status === 'removed') return 'unknown repository';
  if (name === 'push') {
    const after = String(p.after ?? '');
    if (p.ref !== `refs/heads/${repo.defaultBranch}` || !/^[0-9a-f]{40}$/.test(after) || /^0+$/.test(after) || after === repo.mainSha || after === repo.pendingSha) return 'skipped';
    return send(repo.mainSha ? 'update' : 'main', repo, undefined, { base: repo.mainSha || undefined, head: after });
  }
  const pr = p.pull_request;
  const number = Number(pr?.number);
  if (p.action === 'closed') {
    await callAs(service(), 'github_close_pull', [repo.repoId, number]);
    return 'closed';
  }
  if (!OPENS.has(p.action)) return 'ignored';
  // Only pull requests into the default branch, from the same repository, and not drafts.
  if (pr.base?.ref !== repo.defaultBranch || pr.head?.repo?.id !== pr.base?.repo?.id || pr.draft !== false) return 'skipped';
  await callAs(service(), 'github_open_pull', [repo.repoId, number, String(pr.title ?? ''), String(pr.base.sha), String(pr.head.sha)]);
  const pull = await pullOf(repo.repoId, number);
  return pull?.state === 'queued' ? send('pull', repo, pull) : pull?.state ?? 'missing';
}

/** Constant time: both values are hashed first, so the comparison never depends on where they differ. */
async function sameSecret(given: string, expected: string) {
  const [a, b] = await Promise.all([sha256(given), sha256(expected)]);
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

/** The runner's report: record it, then comment on the pull request, or send the pull requests that waited for the main board. */
async function callback({ request }: PluginRequest) {
  if (!(await sameSecret(bearer(request) ?? '', env.GITHUB_RUNNER_SECRET!))) return fail(401, 'REJECTED: this request does not carry the runner secret.');
  const body = await request.json().catch(() => null);
  if (typeof body?.jobId !== 'string' || !JOB_ID.test(body.jobId) || !['ready', 'failed'].includes(body.status) || (body.error !== undefined && typeof body.error !== 'string')) {
    return fail(400, 'REJECTED: send { jobId, status: "ready" | "failed", error }.');
  }
  const fields = { jobId: body.jobId, status: body.status };
  try {
    const job = await jobOf(body.jobId);
    if (!job) {
      log('info', 'github.callback', { ...fields, outcome: 'unknown' });
      return ok();
    }
    try {
      await callAs(service(), 'github_job_done', [body.jobId, body.status, String(body.error ?? '').slice(0, 2000)]);
    } catch (e) {
      if (!isRule(e)) throw e;
      log('info', 'github.callback', { ...fields, outcome: 'refused' }, e);
      return ok();
    }
    if (job.pull) {
      // A newer push may have replaced this job before job_done ran; the module then ignored it, and so does the comment.
      const pull = await pullOf(job.repo.repoId, job.pull.number);
      if (pull && pull.jobId === body.jobId && (pull.state === 'ready' || pull.state === 'failed')) await comment(job.repo, pull, body.status);
      else log('info', 'github.callback', { ...fields, outcome: 'replaced' });
    }
    else if (body.status === 'ready') await sendWaiting(job.repo);
    log('info', 'github.callback', { ...fields, outcome: 'recorded' });
  } catch (e) {
    log('error', 'github.callback', { ...fields, outcome: 'failed' }, e);
  }
  return ok();
}

/** One comment per pull request, edited in place. */
async function comment(repo: Repo, pull: Pull, status: 'ready' | 'failed') {
  const line = pull.boardSlug ? `**Board of this pull request:** ${linkOf(pull.boardSlug)}` : '';
  const text = status === 'ready'
    ? `${line}\n\nGreen is added, orange is changed, red is removed.`
    : `The board for this pull request could not be drawn. The next push tries again.${line ? `\n\n${line}` : ''}`;
  const token = await appToken(repo.installationId, { repositoryId: repo.repoId, write: true });
  const id = await upsertComment(token, repo.fullName, pull.number, pull.commentId, text);
  if (id !== pull.commentId) await callAs(service(), 'github_set_comment', [pull.id, id]);
}

/** The main board is drawn: each waiting pull request gets its copy (open again) and its job. */
async function sendWaiting(stale: Repo) {
  const repo = (await repoOf(stale.repoId)) ?? stale;
  for (const w of await waitingPulls(repo.repoId)) {
    try {
      await callAs(service(), 'github_open_pull', [repo.repoId, w.number, w.title, w.baseSha, w.headSha]);
      const pull = await pullOf(repo.repoId, w.number);
      if (pull?.state === 'queued') await send('pull', repo, pull);
    } catch (e) {
      log('warn', 'github.callback', { repoId: String(repo.repoId), pull: w.number, outcome: isRule(e) ? 'refused' : 'failed' }, e);
    }
  }
}

/** Try again, as an owner or admin who sees the repository: a failed main board, or one whose job went quiet for 30 minutes. */
async function retry({ request }: PluginRequest) {
  const token = bearer(request);
  if (!token) return fail(401, 'REJECTED: sign in again; this request had no session token.');
  const body = await request.json().catch(() => null);
  if (!isId(body?.repoId)) return fail(400, 'REJECTED: send repoId as a decimal repository id.');
  const repoId = BigInt(body.repoId);
  try {
    const [mine] = await sqlAs(token, `SELECT * FROM my_github_repos WHERE repo_id = ${repoId}`);
    if (!mine) return fail(404, 'REJECTED: this repository is not connected to a workspace you can see.');
    const [admin] = await sqlAs(token, `SELECT * FROM my_github_installs WHERE workspace_id = ${BigInt(mine.workspace_id as number)}`);
    if (!admin) return fail(403, 'REJECTED: only a workspace owner or admin can try again.');
    const repo = await repoOf(repoId);
    const quiet = repo?.status === 'drawing' && BigInt(Date.now()) * 1000n - repo.sentAt > STALE_MICROS;
    if (!repo || (repo.status !== 'failed' && !quiet)) return fail(409, 'REJECTED: this board is not failed or stuck, so nothing was sent.');
    const head = await headOf(await appToken(repo.installationId, { repositoryId: repo.repoId }), repo.fullName, repo.defaultBranch);
    // As a push does: a drawn main board gets an update, never a second whole drawing.
    return json({ outcome: await send(repo.mainSha ? 'update' : 'main', repo, undefined, { base: repo.mainSha || undefined, head }) });
  } catch (e) {
    return failure(e, 'github.job');
  }
}
