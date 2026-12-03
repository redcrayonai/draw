// GitHub plugin rules against a real database (PLUGINS.md, "## GitHub"): connect, install,
// repositories, pull requests, the daily job limit and the views. The test plays the dashboard
// server with the service token. Needs no object store. Run alone: it serves the saved ES256
// issuer on STDB_TEST_ISSUER_PORT, as verify-versions-local.mjs does.
//
//   nix develop --command scripts/stdb-test.sh github
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, randomUUID, randomBytes, randomInt } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { identityFromClaims } from '../shared/identity.ts';

registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); }
  catch (error) {
    if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });
const { PLUGIN_TABLES } = await import('../module/src/plugin-meta.generated.ts');

const { STDB_URL: BASE, STDB_DB: DB, STDB_OWNER_TOKEN: OWNER, MCP_ORIGIN, BROWSER_ISSUER, APP_ORIGINS, STDB_TEST_ISSUER_KEY: KEY_FILE } = process.env;
if (!BASE || !DB || !OWNER || DB === 'redcrayon' || !MCP_ORIGIN || !BROWSER_ISSUER || !APP_ORIGINS || !KEY_FILE) {
  throw new Error('run through scripts/stdb-test.sh with an isolated database and test issuers');
}
const OURS = `${MCP_ORIGIN}/agent-id`, APP = APP_ORIGINS.split(',')[0];
const RUN = randomBytes(6).toString('hex');
const NONE = { none: [] };
const named = name => `${name}-${RUN}`;
const nonce = () => randomBytes(32).toString('hex');
const sha = () => randomBytes(20).toString('hex');
const bigId = () => BigInt(randomInt(1, 2 ** 47));
const id = who => ({ __identity__: `0x${who.identity}` });
const hex = value => String(Array.isArray(value) ? value[0] : value.__identity__).replace(/^0x/, '').toLowerCase();

// --- issuer (as verify-versions-local.mjs) ----------------------------------------
if (!existsSync(KEY_FILE)) writeFileSync(KEY_FILE, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'pem', type: 'pkcs8' }), { mode: 0o600 });
const privateKey = createPrivateKey(readFileSync(KEY_FILE));
const JWK = { ...createPublicKey(privateKey).export({ format: 'jwk' }), kid: 'test-issuer', alg: 'ES256', use: 'sig' };
const DISCOVERY = '/.well-known/openid-configuration';
const issuerServer = createServer((req, res) => {
  const { pathname } = new URL(req.url, MCP_ORIGIN);
  const issuer = MCP_ORIGIN + pathname.slice(0, -DISCOVERY.length);
  const body = pathname.endsWith(DISCOVERY)
    ? { issuer, jwks_uri: `${issuer}/jwks.json`, id_token_signing_alg_values_supported: ['ES256'], response_types_supported: ['id_token'], subject_types_supported: ['public'] }
    : pathname.endsWith('/jwks.json') ? { keys: [JWK] } : null;
  res.writeHead(body ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(body));
});
issuerServer.listen(Number(new URL(MCP_ORIGIN).port), '127.0.0.1').unref();
await once(issuerServer, 'listening');
after(() => issuerServer.close());
const b64u = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function as(issuer, subject, claims = {}) {
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64u({ alg: 'ES256', typ: 'JWT', kid: JWK.kid })}.${b64u({ iat: now, exp: now + 900, iss: issuer, sub: subject, ...claims })}`;
  return {
    token: `${input}.${sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`,
    identity: identityFromClaims(issuer, subject),
  };
}
const person = () => as(BROWSER_ISSUER, `user_${randomUUID()}`, { sid: `sess_${randomUUID()}`, azp: APP });
const service = as(OURS, 'service:github-tests', { aud: 'redcrayon-db' });

// --- HTTP API --------------------------------------------------------------------
const camel = value => value.replace(/_([a-z])/g, (_m, c) => c.toUpperCase());
async function call(who, reducer, args = []) {
  const response = await fetch(`${BASE}/v1/database/${DB}/call/${reducer}`, {
    method: 'POST', headers: { Authorization: `Bearer ${who.token ?? who}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value),
  });
  return { status: response.status, text: await response.text() };
}
async function ok(who, reducer, args = []) {
  const response = await call(who, reducer, args);
  assert.equal(response.status, 200, `${reducer} should succeed: ${response.status} ${response.text}`);
}
async function denied(who, reducer, args, message) {
  const response = await call(who, reducer, args);
  assert.equal(response.status, 530, `${reducer} should reject: ${response.status} ${response.text}`);
  assert.match(response.text, message instanceof RegExp ? message : new RegExp(message), `${reducer}: ${response.text}`);
}
async function sql(who, query) {
  const response = await fetch(`${BASE}/v1/database/${DB}/sql`, {
    method: 'POST', headers: { Authorization: `Bearer ${who.token ?? who}`, 'Content-Type': 'text/plain' }, body: query,
  });
  const text = await response.text();
  assert.equal(response.status, 200, `sql ${response.status}: ${text} (${query})`);
  const [result] = JSON.parse(text, (_k, v, ctx) => (typeof v === 'number' && !Number.isSafeInteger(v) && /^-?\d+$/.test(ctx.source) ? BigInt(ctx.source) : v));
  const columns = result.schema.elements.map(column => camel(column.name?.some ?? column.name));
  return result.rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]])));
}
const rows = (who, view) => sql(who, `SELECT * FROM ${view}`);

// --- the plugin, as the dashboard server drives it --------------------------------
async function workspace(who, label) {
  const name = named(label);
  await ok(who, 'create_workspace', [name]);
  return (await rows(who, 'my_workspaces')).find(row => row.name === name).id;
}
async function member(who, workspaceId, target, role = 'member') {
  await rows(target, 'my_workspaces');
  await ok(who, 'set_workspace_member', [workspaceId, id(target), role]);
}
const enable = (who, W, on = true) => ok(who, 'set_workspace_plugin', [W, 'github', on]);
const install = async W => (await sql(OWNER, `SELECT * FROM github_install WHERE workspace_id = ${W}`))[0];
const repoRow = async R => (await sql(OWNER, `SELECT * FROM github_repo WHERE repo_id = ${R}`))[0];
const pullRows = async R => sql(OWNER, `SELECT * FROM github_pull WHERE repo_id = ${R}`);
const count = async (table, B) => (await sql(OWNER, `SELECT id FROM ${table} WHERE board_id = ${B}`)).length;
const boardCount = async () => (await sql(OWNER, 'SELECT id FROM board')).length;

/** A new owner, workspace with the plugin on, and an active installation. */
async function connected(label) {
  const O = person(), W = await workspace(O, label), I = bigId(), n = nonce();
  await enable(O, W);
  await ok(O, 'github_begin_connect', [W, 0n, 'runner-key', n]);
  await ok(service, 'github_complete_install', [n, I, `acct-${label}`]);
  return { O, W, I };
}
/** A connected repository: its main board, drawn ('ready') unless `drawing`. */
async function repo(c, { drawing = false } = {}) {
  const R = bigId();
  await ok(service, 'github_add_repo', [c.I, R, named('owner/repo'), 'main']);
  if (!drawing) {
    const job = `main-${randomUUID()}`;
    await ok(service, 'github_reserve_job', ['main', R, 0, job, sha()]);
    await ok(service, 'github_job_done', [job, 'ready', '']);
  }
  return { R, B: (await repoRow(R)).boardId };
}
const nodeArgs = (B, label, x = 0) => [B, label, '', x, 0, 160, 80, 'ink', false, NONE, NONE, NONE, NONE, NONE, NONE, NONE];
async function nodeOn(who, B, label, x) {
  await ok(who, 'create_node', nodeArgs(B, label, x));
  return (await sql(OWNER, `SELECT * FROM node WHERE board_id = ${B}`)).find(n => n.label === label).id;
}

before(async () => {
  if (!(await rows(OWNER, 'service_account')).some(row => hex(row.identity) === service.identity)) {
    await sql(OWNER, `INSERT INTO service_account (identity, label) VALUES (0x${service.identity}, 'github-tests')`);
  }
});

test("plugin tables with a published board_id declare board: 'outlives'", () => {
  const out = execFileSync('spacetime', ['describe', '--json', '--anonymous', '--no-config', '--server', BASE, DB], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const sections = Object.fromEntries(JSON.parse(out).sections.map(s => Object.entries(s)[0]));
  const github = sections.Tables.filter(table => PLUGIN_TABLES[table.source_name]?.plugin === 'github');
  assert.deepEqual(github.map(table => table.source_name).sort(), ['githubInstall', 'githubPull', 'githubRepo']);
  const withBoard = github.filter(table => sections.Typespace.types[table.product_type_ref].Product.elements.some(column => column.name.some === 'board_id'));
  assert.deepEqual(withBoard.map(table => [table.source_name, PLUGIN_TABLES[table.source_name].board]).sort(), [['githubPull', 'outlives'], ['githubRepo', 'outlives']]);
});

test('begin connect: a member who is not owner or admin is refused', async () => {
  const O = person(), plain = person(), W = await workspace(O, 'gh-connect');
  await enable(O, W);
  await member(O, W, plain);
  await denied(plain, 'github_begin_connect', [W, 0n, 'k', nonce()], /github rule/);
  await denied(service, 'github_begin_connect', [W, 0n, 'k', nonce()], /github rule/);
  await denied(O, 'github_begin_connect', [W, 0n, 'k', 'not-hex'], /github rule/);
  await ok(O, 'github_begin_connect', [W, 0n, 'k', nonce()]);
  assert.equal((await install(W)).status, 'pending');
});

test('complete install: an unknown nonce is refused', async () => {
  await denied(service, 'github_complete_install', [nonce(), bigId(), 'acct'], 'github rule: this connection link expired; press Connect again');
});

test('complete install: a nonce is single use', async () => {
  const O = person(), W = await workspace(O, 'gh-once'), n = nonce();
  await enable(O, W);
  await ok(O, 'github_begin_connect', [W, 0n, 'k', n]);
  await denied(O, 'github_complete_install', [n, bigId(), 'acct'], 'service account only');
  await ok(service, 'github_complete_install', [n, bigId(), 'acct']);
  await denied(service, 'github_complete_install', [n, bigId(), 'acct'], 'connection link expired');
  const row = await install(W);
  assert.equal(row.status, 'active');
  await denied(service, 'github_complete_install', [row.nonce, bigId(), 'acct'], 'connection link expired'); // the used value
  // Connecting again keeps an active installation and, given no key, the old key.
  await ok(O, 'github_begin_connect', [W, 0n, '', nonce()]);
  assert.deepEqual([(await install(W)).status, (await install(W)).runnerKey, (await install(W)).installationId], ['active', 'k', row.installationId]);
});

test('complete install: an installation active in workspace A is refused for workspace B', async () => {
  const A = await connected('gh-a');
  const before = await install(A.W);
  const OB = person(), WB = await workspace(OB, 'gh-b'), n = nonce();
  await enable(OB, WB);
  await ok(OB, 'github_begin_connect', [WB, 0n, 'k', n]);
  await denied(service, 'github_complete_install', [n, A.I, 'acct'], 'github rule: this installation is connected to another workspace');
  assert.deepEqual(await install(A.W), before);
  assert.equal((await install(WB)).status, 'pending');
});

test('add repo: makes a board in the workspace whose members read it as viewer', async () => {
  const c = await connected('gh-repo');
  const viewer = person();
  await member(c.O, c.W, viewer);
  const boards = await boardCount();
  const { R, B } = await repo(c, { drawing: true });
  assert.equal(await boardCount(), boards + 1);
  const row = await repoRow(R);
  assert.deepEqual([row.status, row.mode, row.fullName], ['drawing', 'frozen', named('owner/repo')]);
  assert.equal(row.boardSlug, (await sql(OWNER, `SELECT slug FROM board WHERE id = ${B}`))[0].slug);
  assert.deepEqual((await sql(OWNER, `SELECT * FROM board_workspace WHERE board_id = ${B}`)).map(s => [s.workspaceId, s.defaultRole]), [[c.W, 'viewer']]);
  const listed = (await rows(viewer, 'my_github_repos')).filter(r => r.repoId === Number(R));
  assert.deepEqual(listed.map(r => [r.workspaceId, r.boardId, r.boardSlug, r.status, r.mode]), [[c.W, B, row.boardSlug, 'drawing', 'frozen']]);
  assert.ok((await rows(viewer, 'my_boards')).some(b => b.boardId === B), 'the member reads the board');
  await denied(viewer, 'create_node', nodeArgs(B, 'nope'), 'not authorized: board is read only');
  await ok(c.O, 'create_node', nodeArgs(B, 'admin-may')); // the owner manages it
  await ok(service, 'github_add_repo', [c.I, R, named('owner/repo'), 'main']);
  assert.equal(await boardCount(), boards + 1, 'a second call adds no board');
  // A removed repository comes back with its old board.
  await ok(service, 'github_remove_repo', [R]);
  assert.equal((await repoRow(R)).status, 'removed');
  await ok(service, 'github_add_repo', [c.I, R, named('owner/repo'), 'main']);
  assert.deepEqual([(await repoRow(R)).status, (await repoRow(R)).boardId], ['drawing', B]);
  assert.equal(await boardCount(), boards + 1);
  assert.deepEqual(await rows(person(), 'my_github_repos'), [], 'an outsider sees none');
});

test('open pull: waits while the main board is drawing', async () => {
  const c = await connected('gh-wait');
  const { R } = await repo(c, { drawing: true });
  await ok(service, 'github_open_pull', [R, 7, 'A change', sha(), sha()]);
  const [p] = await pullRows(R);
  assert.deepEqual([p.state, p.boardId], ['waiting', 0]);
  // Once the main board is drawn, the next event gets its copy.
  const job = `main-${randomUUID()}`;
  await ok(service, 'github_reserve_job', ['main', R, 0, job, sha()]);
  await ok(service, 'github_job_done', [job, 'ready', '']);
  await ok(service, 'github_open_pull', [R, 7, 'A change', p.baseSha, p.headSha]);
  const [q] = await pullRows(R);
  assert.equal(q.state, 'queued');
  assert.notEqual(q.boardId, 0);
});

test('open pull: a pull closed while waiting gets its copy when reopened', async () => {
  const c = await connected('gh-reopen');
  const { R } = await repo(c, { drawing: true });
  await ok(service, 'github_open_pull', [R, 8, 'Waits', sha(), sha()]);
  await ok(service, 'github_close_pull', [R, 8]);
  const job = `main-${randomUUID()}`;
  await ok(service, 'github_reserve_job', ['main', R, 0, job, sha()]);
  await ok(service, 'github_job_done', [job, 'ready', '']);
  const [closed] = await pullRows(R);
  await ok(service, 'github_open_pull', [R, 8, 'Waits', closed.baseSha, closed.headSha]);
  const [p] = await pullRows(R);
  assert.equal(p.state, 'queued');
  assert.notEqual(p.boardId, 0);
});

test('reserve job: a pull without a board is refused', async () => {
  const c = await connected('gh-noboard');
  const { R } = await repo(c, { drawing: true });
  await ok(service, 'github_open_pull', [R, 9, 'Waits', sha(), sha()]);
  await denied(service, 'github_reserve_job', ['pull', R, 9, `nb-${RUN}`, sha()], 'github rule: this pull request has no board yet');
  assert.equal((await pullRows(R))[0].state, 'waiting');
});

test('add repo: a repository moved to another workspace drops its old pull boards', async () => {
  const A = await connected('gh-move-a');
  const { R, B } = await repo(A);
  await ok(service, 'github_open_pull', [R, 4, 'Moves', sha(), sha()]);
  await ok(service, 'github_set_comment', [(await pullRows(R))[0].id, 77n]);
  const [old] = await pullRows(R);
  await ok(service, 'github_remove_repo', [R]);
  const NB = await connected('gh-move-b');
  await ok(service, 'github_add_repo', [NB.I, R, named('owner/repo'), 'main']);
  const moved = await repoRow(R);
  assert.deepEqual([moved.workspaceId, moved.status], [NB.W, 'drawing']);
  assert.notEqual(moved.boardId, B);
  const [p] = await pullRows(R);
  assert.deepEqual([p.id, p.state, p.boardId, p.boardSlug, p.jobId, p.drawnSha, p.commentId], [old.id, 'closed', 0, '', '', '', 77]);
  // Its next event waits for the new main board, then copies it into the new workspace.
  await ok(service, 'github_open_pull', [R, 4, 'Moves', p.baseSha, p.headSha]);
  assert.deepEqual([(await pullRows(R))[0].state, (await pullRows(R))[0].boardId], ['waiting', 0]);
  const job = `main-${randomUUID()}`;
  await ok(service, 'github_reserve_job', ['main', R, 0, job, sha()]);
  await ok(service, 'github_job_done', [job, 'ready', '']);
  await ok(service, 'github_open_pull', [R, 4, 'Moves', p.baseSha, p.headSha]);
  const [q] = await pullRows(R);
  assert.equal(q.state, 'queued');
  assert.deepEqual((await sql(OWNER, `SELECT workspace_id FROM board_workspace WHERE board_id = ${q.boardId}`)).map(s => s.workspaceId), [NB.W]);
});

test('add repo: an installation another workspace claims after a reconnect moves its active repositories', async () => {
  const A = await connected('gh-claim-a');
  const { R, B } = await repo(A);
  // A reconnects to a different installation, so the first one is free to claim.
  const again = nonce();
  await ok(A.O, 'github_begin_connect', [A.W, 0n, '', again]);
  await ok(service, 'github_complete_install', [again, bigId(), 'acct-other']);
  const OB = person(), WB = await workspace(OB, 'gh-claim-b'), n = nonce();
  await enable(OB, WB);
  await ok(OB, 'github_begin_connect', [WB, 0n, 'k', n]);
  await ok(service, 'github_complete_install', [n, A.I, 'acct']);
  await ok(service, 'github_add_repo', [A.I, R, named('owner/repo'), 'main']);
  const moved = await repoRow(R);
  assert.deepEqual([moved.workspaceId, moved.status, moved.mainSha], [WB, 'drawing', '']);
  assert.notEqual(moved.boardId, B);
});

test('open pull: copies the main board', async () => {
  const c = await connected('gh-copy');
  const { R, B } = await repo(c);
  const x = await nodeOn(c.O, B, 'x'), y = await nodeOn(c.O, B, 'y', 240);
  await ok(c.O, 'create_edge', [B, x, y, 'calls', 'human:test', NONE, NONE, NONE]);
  await ok(service, 'github_open_pull', [R, 12, 'Copy me', sha(), sha()]);
  const [p] = await pullRows(R);
  assert.equal(p.state, 'queued');
  assert.notEqual(p.boardId, B);
  assert.deepEqual([await count('node', p.boardId), await count('edge', p.boardId)], [2, 1]);
  assert.deepEqual([await count('node', B), await count('edge', B)], [2, 1]);
  assert.equal((await sql(OWNER, `SELECT name FROM board WHERE id = ${p.boardId}`))[0].name, `${named('owner/repo')} #12`);
  assert.equal(p.boardSlug, (await sql(OWNER, `SELECT slug FROM board WHERE id = ${p.boardId}`))[0].slug);
  assert.deepEqual((await sql(OWNER, `SELECT * FROM board_workspace WHERE board_id = ${p.boardId}`)).map(s => [s.workspaceId, s.defaultRole]), [[c.W, 'viewer']]);
  const viewer = person();
  await member(c.O, c.W, viewer);
  assert.ok((await rows(viewer, 'my_boards')).some(b => b.boardId === p.boardId), 'the member reads the pull request board');
  await denied(viewer, 'create_node', nodeArgs(p.boardId, 'nope'), 'not authorized: board is read only');
});

test('open pull twice with the same head is one board', async () => {
  const c = await connected('gh-twice');
  const { R } = await repo(c);
  const base = sha(), head = sha();
  await ok(service, 'github_open_pull', [R, 3, 'Twice', base, head]);
  const boards = await boardCount();
  await ok(service, 'github_open_pull', [R, 3, 'Twice', base, head]);
  assert.equal(await boardCount(), boards);
  assert.equal((await pullRows(R)).length, 1);
  // Sent with that head: a repeated delivery changes nothing.
  const job = `pull-${randomUUID()}`;
  await ok(service, 'github_reserve_job', ['pull', R, 3, job, head]);
  await ok(service, 'github_open_pull', [R, 3, 'Renamed', base, head]);
  const [p] = await pullRows(R);
  assert.deepEqual([p.state, p.jobId, p.title], ['sent', job, 'Twice']);
});

test('reserve job: the 101st job of a day is refused', async () => {
  const c = await connected('gh-limit');
  const { R } = await repo(c, { drawing: true });
  for (let i = 0; i < 100; i++) await ok(service, 'github_reserve_job', ['main', R, 0, `j${i}-${RUN}`, sha()]);
  await denied(service, 'github_reserve_job', ['main', R, 0, `j100-${RUN}`, sha()], 'github rule: this workspace reached its daily limit of 100 boards drawn');
  assert.equal((await install(c.W)).jobsCount, 100);
  const [mine] = (await rows(c.O, 'my_github_installs')).filter(r => r.workspaceId === c.W);
  assert.deepEqual([mine.account, mine.status, mine.limited], ['acct-gh-limit', 'active', true]);
  assert.ok(!('runnerKey' in mine) && !('nonce' in mine), 'never the key or nonce');
  await denied(service, 'github_reserve_job', ['other', R, 0, `jx-${RUN}`, sha()], /github rule/);
});

test('job done: ready sets drawnSha / mainSha; an unknown job id changes nothing', async () => {
  const c = await connected('gh-done');
  const { R } = await repo(c, { drawing: true });
  const main = sha(), mainJob = `main-${randomUUID()}`;
  await ok(service, 'github_reserve_job', ['main', R, 0, mainJob, main]);
  assert.deepEqual([(await repoRow(R)).pendingSha, (await repoRow(R)).mainSha], [main, '']);
  await ok(service, 'github_job_done', [mainJob, 'ready', '']);
  assert.deepEqual([(await repoRow(R)).status, (await repoRow(R)).mainSha], ['ready', main]);
  const head = sha(), pullJob = `pull-${randomUUID()}`;
  await ok(service, 'github_open_pull', [R, 5, 'Done', sha(), head]);
  await ok(service, 'github_reserve_job', ['pull', R, 5, pullJob, head]);
  await ok(service, 'github_job_done', [pullJob, 'ready', '']);
  let [p] = await pullRows(R);
  assert.deepEqual([p.state, p.drawnSha], ['ready', head]);
  // Drawn at this head: a repeated delivery changes nothing.
  await ok(service, 'github_open_pull', [R, 5, 'Done', p.baseSha, head]);
  assert.equal((await pullRows(R))[0].state, 'ready');
  const before = [await repoRow(R), await pullRows(R)];
  await ok(service, 'github_job_done', [`gone-${randomUUID()}`, 'failed', 'x']);
  assert.deepEqual([await repoRow(R), await pullRows(R)], before);
  // A failure keeps its error, at most 2000 characters.
  const failJob = `pull-${randomUUID()}`;
  await ok(service, 'github_open_pull', [R, 5, 'Done', p.baseSha, sha()]);
  await ok(service, 'github_reserve_job', ['pull', R, 5, failJob, '']);
  await ok(service, 'github_job_done', [failJob, 'failed', 'e'.repeat(3000)]);
  [p] = await pullRows(R);
  assert.deepEqual([p.state, p.error.length], ['failed', 2000]);
  await ok(service, 'github_set_comment', [p.id, 99n]);
  assert.equal((await pullRows(R))[0].commentId, 99);
});

test('plugin off: add repo, open pull and reserve job are refused; close pull still works', async () => {
  const c = await connected('gh-off');
  const { R } = await repo(c);
  await ok(service, 'github_open_pull', [R, 1, 'Off', sha(), sha()]);
  await enable(c.O, c.W, false);
  await denied(service, 'github_add_repo', [c.I, bigId(), 'owner/other', 'main'], /github rule/);
  await denied(service, 'github_open_pull', [R, 2, 'Off', sha(), sha()], /github rule/);
  await denied(service, 'github_reserve_job', ['pull', R, 1, `off-${RUN}`, sha()], /github rule/);
  assert.deepEqual(await rows(c.O, 'my_github_repos'), [], 'the list hides while off');
  await ok(service, 'github_close_pull', [R, 1]);
  assert.equal((await pullRows(R))[0].state, 'closed');
  await ok(service, 'github_uninstall', [c.I]);
  assert.deepEqual([(await install(c.W)).status, (await repoRow(R)).status], ['removed', 'removed']);
});

test('service views are empty for a signed-in person', async () => {
  const c = await connected('gh-views');
  await repo(c);
  for (const view of ['github_service_installs', 'github_service_repos', 'github_service_pulls']) {
    assert.deepEqual(await rows(c.O, view), [], view);
  }
  assert.ok((await rows(service, 'github_service_installs')).some(r => r.workspaceId === c.W));
  assert.ok((await rows(service, 'github_service_repos')).some(r => r.workspaceId === c.W));
});

test("set mode: 'live' is refused", async () => {
  const c = await connected('gh-mode');
  const { R } = await repo(c);
  const plain = person();
  await member(c.O, c.W, plain);
  await denied(c.O, 'github_set_mode', [R, 'live'], 'github rule: only the frozen compare mode is available');
  await denied(plain, 'github_set_mode', [R, 'frozen'], /github rule/);
  await ok(c.O, 'github_set_mode', [R, 'frozen']);
  assert.equal((await repoRow(R)).mode, 'frozen');
});
