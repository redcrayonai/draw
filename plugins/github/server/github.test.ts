// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash, createHmac, generateKeyPairSync } from 'node:crypto';
import { env } from '$env/dynamic/private';
import { configured, handle } from './index';
import { send } from './jobs';
import { pullOf, repoOf } from './state';

// A fake database that keeps the GitHub tables (snake_case, as the service views answer) and
// applies the reducers the way plugins/github/module/index.ts does; and a fake code host and runner.
const SHA = (c: string) => c.repeat(40);
const OFF = 'github rule: the GitHub plugin is off in this workspace; a workspace owner or admin can turn it on';
const LIMIT = 'github rule: this workspace reached its daily limit of 100 boards drawn';
const RUNNER_KEY = 'rcak_' + 'b'.repeat(32) + '_' + 'c'.repeat(64);
const CLONE = 'ghs_CLONE_secret_value';
const COMMENT = 'ghs_COMMENT_secret_value';
const SECRET = 'runner-shared-secret';
const HOOK = 'webhook-secret';
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;

type Row = Record<string, any>;
let db: { installs: Row[]; repos: Row[]; pulls: Row[]; accounts: Row[]; keys: Row[]; myRepos: Row[]; myInstalls: Row[] };
let off: boolean; // the workspace's plugin switch
let limited: boolean;
let sees: number[]; // installations the person's code-host account can see
let hostRepos: Row[];
let runnerAnswer: () => Response;
let calls: { path: string; token: string; args: any[] }[];
let host: { method: string; url: string; auth: string; body: any }[];
let runner: { auth: string; body: any }[];
let nextId: number;

const ts = (micros: number) => ({ __timestamp_micros_since_unix_epoch__: micros });
const table = (rows: Row[]) => {
  const columns = Object.keys(rows[0] ?? { x: 0 });
  return new Response(JSON.stringify([{ schema: { elements: columns.map((name) => ({ name: { some: name } })) }, rows: rows.map((r) => columns.map((c) => r[c])) }]));
};
const refuse = (text: string) => new Response(text, { status: 530 });
const views = (token: string): Record<string, Row[]> => ({
  github_service_installs: token === 'service-token' ? db.installs : [],
  github_service_repos: token === 'service-token' ? db.repos : [],
  github_service_pulls: token === 'service-token' ? db.pulls : [],
  my_workspace_service_accounts: token === 'person-token' ? db.accounts : [],
  my_github_repos: token === 'person-token' ? db.myRepos : [],
  my_github_installs: token === 'person-token' ? db.myInstalls : [],
});
function sql(token: string, q: string): Response {
  const m = /^SELECT \* FROM (\w+)(?: WHERE (\w+) = '?([^']*?)'?)?$/.exec(q.trim());
  if (!m) throw new Error(`unexpected SQL: ${q}`);
  const rows = views(token)[m[1]];
  if (!rows) throw new Error(`unknown view ${m[1]}`);
  return table(m[2] ? rows.filter((r) => String(r[m[2]]) === m[3]) : rows);
}
const repoRow = (id: number) => db.repos.find((r) => r.repo_id === id);
const pullRow = (repo: number, n: number) => db.pulls.find((p) => p.repo_id === repo && p.number === n);
function reduce(name: string, a: any[]): Response | undefined {
  switch (name) {
    case 'create_workspace_service_account': db.accounts.push({ id: nextId++, workspace_id: a[0], name: a[1], role: a[2], all_boards: a[3] }); return;
    case 'create_workspace_api_key': db.keys.push({ service_account_id: a[0], key_id: a[1], key_hash: a[2], role: a[4], all_boards: a[5], expires_at: a[7] }); return;
    case 'github_begin_connect': {
      if (off) return refuse(OFF);
      const old = db.installs.find((i) => i.workspace_id === a[0]);
      if (old) Object.assign(old, { service_account_id: a[1], nonce: a[3], runner_key: a[2] || old.runner_key });
      else db.installs.push({ workspace_id: a[0], installation_id: 0, account: '', runner_key: a[2], service_account_id: a[1], nonce: a[3], nonce_at: ts(1), status: 'pending', jobs_day: 0, jobs_count: 0 });
      return;
    }
    case 'github_complete_install': {
      const row = db.installs.find((i) => i.nonce === a[0]);
      if (!row) return refuse('github rule: this connection link expired; press Connect again');
      if (db.installs.some((i) => i.installation_id === a[1] && i.workspace_id !== row.workspace_id && i.status === 'active')) return refuse('github rule: this installation is connected to another workspace');
      Object.assign(row, { installation_id: a[1], account: a[2], status: 'active', nonce: `used:${row.workspace_id}` });
      return;
    }
    case 'github_add_repo': {
      const install = db.installs.find((i) => i.installation_id === a[0] && i.status === 'active');
      if (!install) return refuse('github rule: this installation is not connected');
      if (off) return refuse(OFF);
      const old = repoRow(a[1]);
      if (old && old.status !== 'removed') return;
      if (old) { Object.assign(old, { status: 'drawing' }); return; }
      const board = nextId++;
      db.repos.push({ repo_id: a[1], workspace_id: install.workspace_id, installation_id: a[0], full_name: a[2], default_branch: a[3], board_id: board, board_slug: `slug-${board}`,
        main_sha: '', pending_sha: '', mode: 'frozen', status: 'drawing', job_id: '', sent_at: ts(0), error: '' });
      return;
    }
    case 'github_open_pull': {
      const repo = repoRow(a[0]);
      if (!repo || repo.status === 'removed') return refuse('github rule: this repository is not connected');
      if (off) return refuse(OFF);
      const old = pullRow(a[0], a[1]);
      const copy = () => { const board = nextId++; return { board_id: board, board_slug: `slug-${board}`, state: 'queued' }; };
      if (!old) {
        db.pulls.push({ id: nextId++, repo_id: a[0], number: a[1], title: a[2], base_sha: a[3], head_sha: a[4], drawn_sha: '', job_id: '', sent_at: ts(0), comment_id: 0, error: '',
          ...(repo.status === 'ready' ? copy() : { board_id: 0, board_slug: '', state: 'waiting' }) });
        return;
      }
      if ((old.state === 'ready' && a[4] === old.drawn_sha) || (old.state === 'sent' && a[4] === old.head_sha)) return;
      Object.assign(old, { title: a[2], head_sha: a[4], ...(old.board_id !== 0 ? { state: 'queued' } : repo.status === 'ready' ? copy() : { state: 'waiting' }), job_id: '' });
      return;
    }
    case 'github_reserve_job': {
      const repo = repoRow(a[1]);
      if (!repo || repo.status === 'removed') return refuse('github rule: this repository is not connected');
      if (off) return refuse(OFF);
      const pull = a[0] === 'pull' ? pullRow(a[1], a[2]) : undefined;
      if (pull && pull.board_id === 0) return refuse('github rule: this pull request has no board yet');
      if (limited) return refuse(LIMIT);
      if (pull) Object.assign(pull, { job_id: a[3], sent_at: ts(Date.now() * 1000), state: 'sent' });
      else Object.assign(repo, { job_id: a[3], sent_at: ts(Date.now() * 1000), pending_sha: a[4] });
      return;
    }
    case 'github_job_done': {
      const pull = db.pulls.find((p) => p.job_id === a[0]);
      const repo = pull ? repoRow(pull.repo_id) : db.repos.find((r) => r.job_id === a[0]);
      if (!a[0] || !repo) return;
      if (off) return refuse(OFF);
      if (pull) Object.assign(pull, a[1] === 'ready' ? { state: 'ready', drawn_sha: pull.head_sha } : { state: 'failed', error: a[2] });
      else Object.assign(repo, a[1] === 'ready' ? { status: 'ready', main_sha: repo.pending_sha } : { status: 'failed', error: a[2] });
      return;
    }
    case 'github_set_comment': { const pull = db.pulls.find((p) => p.id === a[0]); if (pull) pull.comment_id = a[1]; return; }
    case 'github_close_pull': { const pull = pullRow(a[0], a[1]); if (pull) Object.assign(pull, { state: 'closed', job_id: '' }); return; }
    case 'github_remove_repo': { const repo = repoRow(a[0]); if (repo) Object.assign(repo, { status: 'removed', job_id: '' }); return; }
    case 'github_uninstall':
      for (const i of db.installs.filter((i) => i.installation_id === a[0])) i.status = 'removed';
      for (const r of db.repos.filter((r) => r.installation_id === a[0])) Object.assign(r, { status: 'removed', job_id: '' });
      return;
  }
  throw new Error(`unexpected reducer ${name}`);
}

const fetchMock = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
  const url = new URL(String(input));
  const headers = (init.headers ?? {}) as Record<string, string>;
  const auth = String(headers.authorization ?? '');
  const body = init.body === undefined ? undefined : String(init.body);
  if (url.host === 'db.test') {
    const path = url.pathname.replace('/v1/database/dash/', '');
    const token = auth.replace('Bearer ', '');
    if (path === 'sql') return sql(token, body!);
    const name = path.replace('call/', '');
    const args = JSON.parse(body!);
    calls.push({ path: name, token, args });
    return reduce(name, args) ?? new Response('');
  }
  if (url.href === 'https://runner.test/') {
    runner.push({ auth, body: JSON.parse(body!) });
    return runnerAnswer();
  }
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  host.push({ method: init.method ?? 'GET', url: url.href, auth, body: body && JSON.parse(body) });
  if (url.href === 'https://github.com/login/oauth/access_token') return json({ access_token: 'gho_person' });
  if (url.pathname === '/user/installations') return json({ installations: sees.map((id) => ({ id })) });
  if (/^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)) return json({ token: JSON.parse(body!).permissions.pull_requests ? COMMENT : CLONE }, 201);
  if (url.pathname === '/installation/repositories') return json({ repositories: hostRepos });
  const commit = /^\/repos\/([^/]+\/[^/]+)\/commits\/(.+)$/.exec(url.pathname);
  if (commit) return json({ sha: SHA('d') });
  if (/^\/repos\/[^/]+\/[^/]+\/compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}$/.test(url.pathname)) return json({ merge_base_commit: { sha: SHA('9') } });
  if (/\/issues\/\d+\/comments$/.test(url.pathname)) return json({ id: 900 }, 201);
  if (/\/issues\/comments\/\d+$/.test(url.pathname)) return json({ id: Number(url.pathname.split('/').at(-1)) });
  throw new Error(`unexpected fetch ${url.href}`);
});
vi.stubGlobal('fetch', fetchMock);

const logs = () => [...vi.mocked(console.info).mock.calls, ...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls].map((c) => c.join(' '));

beforeEach(() => {
  Object.assign(env, {
    SPACETIMEDB_URL: 'http://db.test', SPACETIMEDB_DB: 'dash', SPACETIMEDB_SERVICE_TOKEN: 'service-token',
    GITHUB_APP_ID: '123', GITHUB_APP_PRIVATE_KEY: PEM, GITHUB_WEBHOOK_SECRET: HOOK, GITHUB_APP_SLUG: 'draw-boards',
    GITHUB_APP_CLIENT_ID: 'client-id', GITHUB_APP_CLIENT_SECRET: 'client-secret', GITHUB_RUNNER_URL: 'https://runner.test/',
    GITHUB_RUNNER_SECRET: SECRET, GITHUB_CALLBACK_URL: 'https://dash.test/api/plugins/github/callback',
  });
  vi.stubEnv('VITE_CANVAS_URL', 'https://canvas.test');
  vi.stubEnv('VITE_SPACETIME_DB', 'dash');
  db = { installs: [], repos: [], pulls: [], accounts: [], keys: [], myRepos: [], myInstalls: [] };
  off = false; limited = false; sees = [55]; nextId = 100;
  hostRepos = [{ id: 7, full_name: 'acme/app', default_branch: 'main', owner: { login: 'acme' } }];
  runnerAnswer = () => new Response(JSON.stringify({ status: 'queued' }), { status: 202 });
  calls = []; host = []; runner = [];
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.unstubAllEnvs());

const hit = (method: string, path: string, init: { body?: string | Uint8Array; headers?: Record<string, string>; query?: string; origin?: string } = {}) => {
  const url = new URL(`${init.origin ?? 'https://dash.test'}/api/plugins/github/${path}${init.query ?? ''}`);
  const request = new Request(url, { method, body: init.body as BodyInit | undefined, headers: init.headers });
  return handle({ request, url, path: path.split('/') });
};
const signed = (event: string, payload: unknown, secret = HOOK) => {
  const body = JSON.stringify(payload);
  return hit('POST', 'webhook', { body, headers: { 'x-github-event': event, 'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
};
const reducers = () => calls.map((c) => c.path);
// A connected workspace 1 with installation 55 and repository 7, whose main board is drawn at SHA('a') unless `status` says otherwise.
const connected = (status = 'ready') => {
  db.installs.push({ workspace_id: 1, installation_id: 55, account: 'acme', runner_key: RUNNER_KEY, service_account_id: 9, nonce: 'used:1', nonce_at: ts(1), status: 'active', jobs_day: 0, jobs_count: 0 });
  db.repos.push({ repo_id: 7, workspace_id: 1, installation_id: 55, full_name: 'acme/app', default_branch: 'main', board_id: 20, board_slug: 'main-board',
    main_sha: status === 'ready' ? SHA('a') : '', pending_sha: status === 'ready' ? SHA('a') : '', mode: 'frozen', status, job_id: '', sent_at: ts(0), error: '' });
};
const pr = (action: string, over: { draft?: boolean; fork?: boolean; base?: string; head?: string; number?: number } = {}) => ({
  action,
  repository: { id: 7, full_name: 'acme/app' },
  installation: { id: 55 },
  pull_request: {
    number: over.number ?? 12, title: 'Add billing', draft: over.draft ?? false,
    base: { ref: over.base ?? 'main', sha: SHA('a'), repo: { id: 7 } },
    head: { ref: 'feature', sha: over.head ?? SHA('e'), repo: { id: over.fork ? 99 : 7 } },
  },
});

describe('configured', () => {
  it('needs every setting and the service token', () => {
    expect(configured()).toBe(true);
    env.GITHUB_CALLBACK_URL = ' ';
    expect(configured()).toBe(false);
    env.GITHUB_CALLBACK_URL = 'https://dash.test/cb';
    delete env.SPACETIMEDB_SERVICE_TOKEN;
    expect(configured()).toBe(false);
  });
});

describe('connect', () => {
  const connect = () => hit('POST', 'connect', { body: JSON.stringify({ workspaceId: '1' }), headers: { authorization: 'Bearer person-token' } });

  it('creates the runner account and key as the person, then begins the connection with a nonce', async () => {
    const response = await connect();
    expect(response.status).toBe(200);
    const { installUrl } = await response.json();
    expect(reducers()).toEqual(['github_begin_connect', 'create_workspace_service_account', 'create_workspace_api_key', 'github_begin_connect']);
    expect(calls.every((c) => c.token === 'person-token')).toBe(true);
    expect(calls[0].args.slice(0, 3)).toEqual([1, 0, '']); // checks role and switch before anything is created
    expect(calls[1].args).toEqual([1, 'GitHub plugin', 'editor', true, []]);
    const [accountId, keyId, keyHash, , role, allBoards, boardIds, expires] = calls[2].args;
    expect(accountId).toBe(100);
    expect(keyId).toMatch(/^[0-9a-f]{32}$/);
    expect([role, allBoards, boardIds, expires]).toEqual(['editor', true, [], { none: [] }]);
    const [workspaceId, serviceAccountId, runnerKey, nonce] = calls[3].args;
    expect(calls[0].args[3]).toBe(nonce);
    expect([workspaceId, serviceAccountId]).toEqual([1, 100]);
    expect(runnerKey).toMatch(new RegExp(`^rcak_${keyId}_[0-9a-f]{64}$`));
    expect(createHash('sha256').update(runnerKey).digest('hex')).toBe(keyHash);
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(installUrl).toBe(`https://github.com/apps/draw-boards/installations/new?state=${nonce}`);
    expect(response.headers.get('set-cookie')).toBe(`__Host-github_connect=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600`);
    expect(JSON.stringify(await connect().then((r) => r.json()))).not.toContain('rcak_');
  });

  it('creates nothing again when the workspace already holds a key', async () => {
    connected();
    await connect();
    expect(reducers()).toEqual(['github_begin_connect']);
    expect(calls[0].args.slice(0, 3)).toEqual([1, 9, '']);
  });

  it('passes a refusal on, creates no account or key, and needs a token', async () => {
    off = true;
    const response = await connect();
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(`REJECTED: ${OFF}`);
    expect(reducers()).toEqual(['github_begin_connect']);
    expect(db.accounts).toEqual([]);
    expect(db.keys).toEqual([]);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await hit('POST', 'connect', { body: JSON.stringify({ workspaceId: '1' }) })).status).toBe(401);
    expect((await hit('POST', 'connect', { body: JSON.stringify({ workspaceId: 'x' }), headers: { authorization: 'Bearer person-token' } })).status).toBe(400);
  });
});

describe('setup', () => {
  const NONCE = 'f'.repeat(64);
  const pending = () => db.installs.push({ workspace_id: 1, installation_id: 0, account: '', runner_key: RUNNER_KEY, service_account_id: 9, nonce: NONCE, nonce_at: ts(1), status: 'pending', jobs_day: 0, jobs_count: 0 });
  const CLEAR = '__Host-github_connect=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0';
  const setup = (query = `?installation_id=55&code=thecode&state=${NONCE}`, cookie: string | null = `other=1; __Host-github_connect=${NONCE}`) =>
    hit('GET', 'setup', { query, headers: cookie === null ? {} : { cookie } });

  it('records the install, adds each repository and sends its main job', async () => {
    pending();
    const response = await setup();
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/workspaces/plugins?workspace=1&github=connected');
    expect(response.headers.get('set-cookie')).toBe(CLEAR);
    expect(reducers()).toEqual(['github_complete_install', 'github_add_repo', 'github_reserve_job']);
    expect(calls.every((c) => c.token === 'service-token')).toBe(true);
    expect(calls[0].args).toEqual([NONCE, 55, 'acme']);
    expect(calls[1].args).toEqual([55, 7, 'acme/app', 'main']);
    expect(calls[2].args).toEqual(['main', 7, 0, expect.any(String), SHA('d')]);
    expect(host.some((h) => h.url === 'https://api.github.com/repos/acme/app/commits/main')).toBe(true);
    expect(runner).toHaveLength(1);
    expect(runner[0].body).toMatchObject({ kind: 'main', repository: 'acme/app', headSha: SHA('d'), board: 'https://canvas.test/#b=slug-100' });
    expect(runner[0].body.baseSha).toBeUndefined();
    expect(logs().join('\n')).not.toContain('thecode');
  });

  it("refuses an installation the person's code-host account cannot see, and changes nothing", async () => {
    pending();
    sees = [54];
    const response = await setup();
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/workspaces/plugins?workspace=1&github=refused');
    expect(calls).toEqual([]);
    expect(runner).toEqual([]);
    expect(db.installs[0].status).toBe('pending');
  });

  it('refuses an installation another workspace holds, and changes nothing (review focus 4)', async () => {
    pending();
    db.installs.push({ workspace_id: 2, installation_id: 55, account: 'acme', runner_key: 'k', service_account_id: 3, nonce: 'used:2', nonce_at: ts(1), status: 'active', jobs_day: 0, jobs_count: 0 });
    const response = await setup();
    expect(response.headers.get('location')).toBe('/workspaces/plugins?workspace=1&github=refused');
    expect(reducers()).toEqual(['github_complete_install']);
    expect(db.repos).toEqual([]);
    expect(runner).toEqual([]);
  });

  it('needs installation_id, code and state; an unknown state changes nothing', async () => {
    pending();
    for (const q of ['?code=c&state=' + NONCE, '?installation_id=55&state=' + NONCE, '?installation_id=55&code=c', '?installation_id=x&code=c&state=' + NONCE]) {
      expect((await setup(q)).headers.get('location')).toBe('/workspaces/plugins?github=refused');
    }
    const unknown = await setup(`?installation_id=55&code=c&state=${'e'.repeat(64)}`, `__Host-github_connect=${'e'.repeat(64)}`);
    expect(unknown.headers.get('location')).toBe('/workspaces/plugins?github=expired');
    expect(unknown.headers.get('set-cookie')).toBe(CLEAR);
    expect(calls).toEqual([]);
    expect(host).toEqual([]);
  });
});

describe('setup cookie', () => {
  const NONCE = 'f'.repeat(64);
  const pending = () => db.installs.push({ workspace_id: 1, installation_id: 0, account: '', runner_key: RUNNER_KEY, service_account_id: 9, nonce: NONCE, nonce_at: ts(1), status: 'pending', jobs_day: 0, jobs_count: 0 });
  const setup = (headers: Record<string, string>, origin?: string) => hit('GET', 'setup', { query: `?installation_id=55&code=thecode&state=${NONCE}`, headers, origin });
  const PLAIN_CLEAR = 'github_connect=; HttpOnly; SameSite=Lax; Path=/api/plugins/github/setup; Max-Age=0';

  it("refuses a return without the connecting browser's cookie, before any code exchange or reducer", async () => {
    pending();
    // Over https only the __Host- cookie counts: a plain github_connect (which any subdomain could set) is refused.
    for (const headers of [{}, { cookie: `__Host-github_connect=${'e'.repeat(64)}` }, { cookie: '__Host-github_connect=' }, { cookie: `x__Host-github_connect=${NONCE}` }, { cookie: `github_connect=${NONCE}` }]) {
      const response = await setup(headers);
      expect(response.status).toBe(303);
      expect(response.headers.get('location')).toBe('/workspaces/plugins?github=refused');
      expect(response.headers.get('set-cookie')).toBe('__Host-github_connect=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
    }
    // Over plain http (local development) the __Host- cookie does not count either.
    const plain = await setup({ cookie: `__Host-github_connect=${NONCE}` }, 'http://dash.test');
    expect(plain.headers.get('location')).toBe('/workspaces/plugins?github=refused');
    expect(plain.headers.get('set-cookie')).toBe(PLAIN_CLEAR);
    expect(calls).toEqual([]);
    expect(host).toEqual([]);
    expect(db.installs[0].status).toBe('pending');
  });

  it('proceeds with the matching cookie', async () => {
    pending();
    const response = await setup({ cookie: `__Host-github_connect=${NONCE}` });
    expect(response.headers.get('location')).toBe('/workspaces/plugins?workspace=1&github=connected');
    expect(reducers()[0]).toBe('github_complete_install');
  });

  it('behind a proxy that ends TLS (x-forwarded-proto: https) uses the __Host- cookie', async () => {
    const connect = await hit('POST', 'connect', { origin: 'http://dash.test', body: JSON.stringify({ workspaceId: '1' }), headers: { authorization: 'Bearer person-token', 'x-forwarded-proto': 'https' } });
    const nonce = calls.at(-1)!.args[3];
    expect(connect.headers.get('set-cookie')).toBe(`__Host-github_connect=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=3600`);
    const refused = await setup({ cookie: `github_connect=${nonce}`, 'x-forwarded-proto': 'https' }, 'http://dash.test');
    expect(refused.headers.get('location')).toBe('/workspaces/plugins?github=refused');
    expect(refused.headers.get('set-cookie')).toBe('__Host-github_connect=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  });

  it('over plain http (local development) sets and accepts the plain cookie', async () => {
    const connect = await hit('POST', 'connect', { origin: 'http://dash.test', body: JSON.stringify({ workspaceId: '1' }), headers: { authorization: 'Bearer person-token' } });
    const nonce = calls.at(-1)!.args[3];
    expect(connect.headers.get('set-cookie')).toBe(`github_connect=${nonce}; HttpOnly; SameSite=Lax; Path=/api/plugins/github/setup; Max-Age=3600`);
    calls = [];
    const response = await hit('GET', 'setup', { origin: 'http://dash.test', query: `?installation_id=55&code=thecode&state=${nonce}`, headers: { cookie: `github_connect=${nonce}` } });
    expect(response.headers.get('location')).toBe('/workspaces/plugins?workspace=1&github=connected');
    expect(response.headers.get('set-cookie')).toBe(PLAIN_CLEAR);
    expect(reducers()[0]).toBe('github_complete_install');
  });
});

describe('webhook', () => {
  it('a body with a bad signature calls no database function', async () => {
    connected();
    const response = await signed('pull_request', pr('opened'), 'wrong-secret');
    expect(response.status).toBe(401);
    expect(calls).toEqual([]);
    expect(fetchMock.mock.calls.filter(([u]) => String(u).includes('db.test'))).toEqual([]);
    expect((await hit('POST', 'webhook', { body: '{}', headers: { 'x-github-event': 'push' } })).status).toBe(401);
  });

  it('refuses a body over 5 MiB before verifying it', async () => {
    const response = await hit('POST', 'webhook', { body: new Uint8Array(5 * 1024 * 1024 + 1), headers: { 'x-github-event': 'push', 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) } });
    expect(response.status).toBe(413);
    expect(calls).toEqual([]);
  });

  it('opens a pull request into the default branch and sends its job', async () => {
    connected();
    const response = await signed('pull_request', pr('opened'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(reducers()).toEqual(['github_open_pull', 'github_reserve_job']);
    expect(calls[0].args).toEqual([7, 12, 'Add billing', SHA('a'), SHA('e')]);
    expect(runner).toHaveLength(1);
    expect(runner[0].body).toMatchObject({ kind: 'pull', pull: 12, title: 'Add billing', headSha: SHA('e'), board: `https://canvas.test/#b=${db.pulls[0].board_slug}` });
    expect(db.pulls[0].board_slug).not.toBe('main-board');
  });

  it("a pull job's baseSha is the merge base of the base it opened on and its head, asked with the job's clone token", async () => {
    connected();
    await signed('pull_request', pr('opened'));
    const compare = host.filter((h) => h.url.includes('/compare/'));
    expect(compare.map((h) => [h.url, h.auth])).toEqual([[`https://api.github.com/repos/acme/app/compare/${SHA('a')}...${SHA('e')}`, `Bearer ${CLONE}`]]);
    expect(runner[0].body.baseSha).toBe(SHA('9'));
    expect(db.pulls[0].base_sha).toBe(SHA('a'));
  });

  it("a fork's pull request and a draft get no board", async () => {
    connected();
    await signed('pull_request', pr('opened', { fork: true }));
    await signed('pull_request', pr('opened', { draft: true }));
    await signed('pull_request', pr('opened', { base: 'release' }));
    expect(calls).toEqual([]);
    expect(runner).toEqual([]);
  });

  it('the same synchronize delivered twice sends one job', async () => {
    connected();
    await signed('pull_request', pr('opened'));
    await signed('pull_request', pr('synchronize', { head: SHA('f') }));
    await signed('pull_request', pr('synchronize', { head: SHA('f') }));
    expect(runner.map((r) => r.body.headSha)).toEqual([SHA('e'), SHA('f')]);
    expect(db.pulls[0].state).toBe('sent');
  });

  it('a second push while the first job runs sends the newest head on the same board (review focus 2)', async () => {
    connected();
    await signed('pull_request', pr('opened'));
    const first = runner[0].body.jobId;
    await signed('pull_request', pr('synchronize', { head: SHA('f') }));
    expect(runner).toHaveLength(2);
    expect(runner[1].body).toMatchObject({ headSha: SHA('f'), board: runner[0].body.board, pull: 12 });
    expect(db.pulls).toHaveLength(1);
    // the replaced job's late callback changes nothing and posts nothing
    await hit('POST', 'callback', { body: JSON.stringify({ jobId: first, status: 'ready', error: '' }), headers: { authorization: `Bearer ${SECRET}` } });
    expect(db.pulls[0].state).toBe('sent');
    expect(host.some((h) => h.url.includes('/comments'))).toBe(false);
  });

  it('a pull request opened while the main job runs waits, then is sent when main is ready (review focus 3)', async () => {
    connected('drawing');
    await signed('push', { ref: 'refs/heads/main', after: SHA('a'), repository: { id: 7 } });
    const main = runner[0].body.jobId;
    await signed('pull_request', pr('opened'));
    expect(db.pulls[0].state).toBe('waiting');
    expect(runner).toHaveLength(1);
    const response = await hit('POST', 'callback', { body: JSON.stringify({ jobId: main, status: 'ready', error: '' }), headers: { authorization: `Bearer ${SECRET}` } });
    expect(response.status).toBe(200);
    expect(reducers().slice(-3)).toEqual(['github_job_done', 'github_open_pull', 'github_reserve_job']);
    expect(runner).toHaveLength(2);
    expect(runner[1].body).toMatchObject({ kind: 'pull', pull: 12, board: `https://canvas.test/#b=${db.pulls[0].board_slug}` });
  });

  it('a workspace with the plugin off, or a removed install, gets no job and no board (review focus 1)', async () => {
    connected();
    off = true;
    expect((await signed('pull_request', pr('opened'))).status).toBe(200);
    expect((await signed('push', { ref: 'refs/heads/main', after: SHA('b'), repository: { id: 7 } })).status).toBe(200);
    expect(db.pulls).toEqual([]);
    expect(runner).toEqual([]);
    expect(logs().some((l) => l.includes('"event":"github.webhook"'))).toBe(true);
    off = false;
    await signed('installation', { action: 'deleted', installation: { id: 55 } });
    calls = [];
    expect((await signed('pull_request', pr('opened'))).status).toBe(200);
    expect((await signed('push', { ref: 'refs/heads/main', after: SHA('b'), repository: { id: 7 } })).status).toBe(200);
    expect(calls).toEqual([]);
    expect(runner).toEqual([]);
  });

  it('closes a pull request', async () => {
    connected();
    await signed('pull_request', pr('opened'));
    await signed('pull_request', pr('closed'));
    expect(reducers().at(-1)).toBe('github_close_pull');
    expect(calls.at(-1)!.args).toEqual([7, 12]);
  });

  it('a push to the default branch sends an update from the drawn commit; a repeat or another branch does nothing', async () => {
    connected();
    await signed('push', { ref: 'refs/heads/main', after: SHA('b'), repository: { id: 7 } });
    expect(runner[0].body).toMatchObject({ kind: 'update', baseSha: SHA('a'), headSha: SHA('b') });
    await signed('push', { ref: 'refs/heads/main', after: SHA('b'), repository: { id: 7 } });
    await signed('push', { ref: 'refs/heads/main', after: SHA('a'), repository: { id: 7 } });
    await signed('push', { ref: 'refs/heads/other', after: SHA('c'), repository: { id: 7 } });
    await signed('push', { ref: 'refs/heads/main', after: SHA('0'), repository: { id: 7 } });
    expect(runner).toHaveLength(1);
  });

  it('installation events uninstall, add and remove repositories', async () => {
    connected();
    hostRepos.push({ id: 8, full_name: 'acme/lib', default_branch: 'trunk', owner: { login: 'acme' } });
    await signed('installation_repositories', { action: 'added', installation: { id: 55 }, repositories_added: [{ id: 8, full_name: 'acme/lib' }] });
    expect(reducers()).toEqual(['github_add_repo', 'github_reserve_job']);
    expect(calls[0].args).toEqual([55, 8, 'acme/lib', 'trunk']);
    expect(runner[0].body).toMatchObject({ kind: 'main', repository: 'acme/lib' });
    await signed('installation_repositories', { action: 'removed', installation: { id: 55 }, repositories_removed: [{ id: 8 }] });
    expect(calls.at(-1)).toMatchObject({ path: 'github_remove_repo', args: [8] });
    await signed('installation', { action: 'deleted', installation: { id: 55 } });
    expect(calls.at(-1)).toMatchObject({ path: 'github_uninstall', args: [55] });
  });

  it('a re-added repository whose main board is drawn gets an update from the drawn commit, not a second whole drawing', async () => {
    connected();
    await signed('installation_repositories', { action: 'removed', installation: { id: 55 }, repositories_removed: [{ id: 7 }] });
    await signed('installation_repositories', { action: 'added', installation: { id: 55 }, repositories_added: [{ id: 7, full_name: 'acme/app' }] });
    expect(reducers().slice(-2)).toEqual(['github_add_repo', 'github_reserve_job']);
    expect(runner).toHaveLength(1);
    expect(runner[0].body).toMatchObject({ kind: 'update', baseSha: SHA('a'), headSha: SHA('d') });
  });

  it("a pull job the runner does not accept says so in the pull request's comment", async () => {
    connected();
    runnerAnswer = () => new Response('busy', { status: 503 });
    await signed('pull_request', pr('opened'));
    expect(db.pulls[0].state).toBe('failed');
    const post = host.find((h) => h.method === 'POST' && h.url.endsWith('/issues/12/comments'))!;
    expect(post.auth).toBe(`Bearer ${COMMENT}`);
    expect(post.body.body).toBe(`The board for this pull request could not be drawn. The next push tries again.\n\n**Board of this pull request:** https://canvas.test/#b=${db.pulls[0].board_slug}`);
    expect(db.pulls[0].comment_id).toBe(900);
  });

  it('answers 200 to other events and unknown repositories', async () => {
    expect((await signed('star', { action: 'created', repository: { id: 7 } })).status).toBe(200);
    expect((await signed('pull_request', pr('opened'))).status).toBe(200);
    expect(calls).toEqual([]);
  });
});

describe('send', () => {
  it('the runner body carries the key and token, and no log call does', async () => {
    connected();
    const repo = (await repoOf(7n))!;
    expect(await send('update', repo, undefined, { base: SHA('a'), head: SHA('b') })).toBe('sent');
    expect(runner[0].auth).toBe(`Bearer ${SECRET}`);
    expect(runner[0].body).toEqual({
      jobId: expect.stringMatching(/^[0-9a-f-]{36}$/), kind: 'update', repository: 'acme/app', baseSha: SHA('a'), headSha: SHA('b'),
      cloneToken: CLONE, board: 'https://canvas.test/#b=main-board', boardKey: RUNNER_KEY, callbackUrl: 'https://dash.test/api/plugins/github/callback',
    });
    const tokenRequest = host.find((h) => h.url.endsWith('/access_tokens'))!;
    expect(tokenRequest.body).toEqual({ repository_ids: [7], permissions: { contents: 'read' } });
    expect(logs().length).toBeGreaterThan(0);
    for (const secret of [CLONE, RUNNER_KEY, SECRET, 'eyJ']) expect(logs().join('\n')).not.toContain(secret);
  });

  it("a limit refusal returns 'limited' and never mints a token", async () => {
    connected();
    limited = true;
    expect(await send('update', (await repoOf(7n))!, undefined, { base: SHA('a'), head: SHA('b') })).toBe('limited');
    expect(host).toEqual([]);
    expect(runner).toEqual([]);
  });

  it("a runner that does not accept the job marks it failed: 'unreachable'", async () => {
    connected();
    runnerAnswer = () => new Response('busy', { status: 503 });
    expect(await send('update', (await repoOf(7n))!, undefined, { base: SHA('a'), head: SHA('b') })).toBe('unreachable');
    expect(calls.at(-1)).toMatchObject({ path: 'github_job_done', args: [runner[0].body.jobId, 'failed', 'The runner could not start this job.'] });
    expect(db.repos[0].status).toBe('failed');
  });

  it('never sends a pull request without a board', async () => {
    connected('drawing');
    await signed('pull_request', pr('opened'));
    const pull = (await pullOf(7n, 12))!;
    expect(pull.boardId).toBe(0n);
    await expect(send('pull', (await repoOf(7n))!, pull)).rejects.toThrow(/no board yet/);
    expect(runner).toEqual([]);
    expect(host).toEqual([]);
  });
});

describe('callback', () => {
  const callback = (body: unknown, secret = SECRET) => hit('POST', 'callback', { body: JSON.stringify(body), headers: { authorization: `Bearer ${secret}` } });
  const opened = async () => { connected(); await signed('pull_request', pr('opened')); return runner[0].body.jobId as string; };

  it('refuses a wrong secret', async () => {
    const jobId = await opened();
    calls = [];
    expect((await callback({ jobId, status: 'ready', error: '' }, 'runner-shared-secreT')).status).toBe(401);
    expect((await hit('POST', 'callback', { body: JSON.stringify({ jobId, status: 'ready' }) })).status).toBe(401);
    expect(calls).toEqual([]);
  });

  it("a pull's ready job comments the board link once and keeps the comment id", async () => {
    const jobId = await opened();
    expect((await callback({ jobId, status: 'ready', error: '' })).status).toBe(200);
    expect(reducers().slice(-2)).toEqual(['github_job_done', 'github_set_comment']);
    const post = host.find((h) => h.method === 'POST' && h.url.endsWith('/issues/12/comments'))!;
    expect(post.url).toBe('https://api.github.com/repos/acme/app/issues/12/comments');
    expect(post.auth).toBe(`Bearer ${COMMENT}`);
    const link = `https://canvas.test/#b=${db.pulls[0].board_slug}`;
    expect(post.body.body).toBe(`**Board of this pull request:** ${link}\n\nGreen is added, orange is changed, red is removed.`);
    expect(db.pulls[0]).toMatchObject({ state: 'ready', comment_id: 900 });
    // the next job edits the same comment
    await signed('pull_request', pr('synchronize', { head: SHA('f') }));
    await callback({ jobId: runner[1].body.jobId, status: 'failed', error: 'x' });
    const patch = host.find((h) => h.method === 'PATCH')!;
    expect(patch.url).toBe('https://api.github.com/repos/acme/app/issues/comments/900');
    expect(patch.body.body).toBe(`The board for this pull request could not be drawn. The next push tries again.\n\n**Board of this pull request:** ${link}`);
  });

  it('posts no comment when a newer push replaced the job while its callback was recorded', async () => {
    const jobId = await opened();
    // the newer push lands between the callback's lookup and its job_done
    const real = fetchMock.getMockImplementation()!;
    let raced = false;
    fetchMock.mockImplementation(async (input, init) => {
      if (!raced && String(input).endsWith('/call/github_job_done')) {
        raced = true;
        Object.assign(db.pulls[0], { head_sha: SHA('f'), state: 'sent', job_id: 'b'.repeat(8) + '-0000-0000-0000-' + 'b'.repeat(12) });
      }
      return real(input, init);
    });
    try {
      expect((await callback({ jobId, status: 'ready', error: '' })).status).toBe(200);
    } finally {
      fetchMock.mockImplementation(real);
    }
    expect(raced).toBe(true);
    expect(host.some((h) => h.url.includes('/comments'))).toBe(false);
    expect(reducers()).not.toContain('github_set_comment');
  });

  it('an unknown jobId answers 200 and posts no comment', async () => {
    await opened();
    calls = [];
    const response = await callback({ jobId: crypto.randomUUID(), status: 'ready', error: '' });
    expect(response.status).toBe(200);
    expect(host.some((h) => h.url.includes('/comments'))).toBe(false);
    expect(db.pulls[0].state).toBe('sent');
  });

  it('answers 200 and posts no comment while the plugin is off', async () => {
    const jobId = await opened();
    off = true;
    expect((await callback({ jobId, status: 'ready', error: '' })).status).toBe(200);
    expect(host.some((h) => h.url.includes('/comments'))).toBe(false);
  });

  it('refuses a malformed body', async () => {
    expect((await callback({ jobId: "x' OR 1=1", status: 'ready' })).status).toBe(400);
    expect((await callback({ jobId: crypto.randomUUID(), status: 'done' })).status).toBe(400);
  });
});

describe('retry', () => {
  const retry = (repoId = '7') => hit('POST', 'retry', { body: JSON.stringify({ repoId }), headers: { authorization: 'Bearer person-token' } });
  const listed = () => { db.myRepos = [{ repo_id: 7, workspace_id: 1, full_name: 'acme/app', status: db.repos[0].status }]; db.myInstalls = [{ workspace_id: 1, account: 'acme', status: 'active', limited: false }]; };

  it('re-sends a failed main job at the default branch head', async () => {
    connected('failed');
    listed();
    const response = await retry();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'sent' });
    expect(runner[0].body).toMatchObject({ kind: 'main', headSha: SHA('d') });
  });

  it('re-sends a failed update as an update from the drawn commit, never a main job onto a drawn board', async () => {
    connected();
    db.repos[0].status = 'failed';
    listed();
    expect((await retry()).status).toBe(200);
    expect(runner[0].body).toMatchObject({ kind: 'update', baseSha: SHA('a'), headSha: SHA('d') });
  });

  it('re-sends a drawing job sent over 30 minutes ago, not a recent one', async () => {
    connected('drawing');
    listed();
    db.repos[0].sent_at = ts((Date.now() - 10 * 60_000) * 1000);
    expect((await retry()).status).toBe(409);
    expect(runner).toEqual([]);
    db.repos[0].sent_at = ts((Date.now() - 31 * 60_000) * 1000);
    expect((await retry()).status).toBe(200);
    expect(runner).toHaveLength(1);
  });

  it('needs the repository listed for the person and an owner or admin', async () => {
    connected('failed');
    expect((await retry()).status).toBe(404);
    listed();
    db.myInstalls = [];
    expect((await retry()).status).toBe(403);
    expect(runner).toEqual([]);
    expect((await hit('POST', 'retry', { body: JSON.stringify({ repoId: '7' }) })).status).toBe(401);
  });
});

describe('routes', () => {
  it('answers 404 to anything else', async () => {
    expect((await hit('GET', 'connect')).status).toBe(404);
    expect((await hit('POST', 'nope')).status).toBe(404);
  });
});
