// Real database folder access: a board inherits the grants of its folder and the folders above it.
// Run alone after verify-workspaces-local.mjs: it serves the same saved ES256 issuer on STDB_TEST_ISSUER_PORT.
// The first cases seed placements, grants and folder defaults with owner SQL; later cases use the folder reducers.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, randomUUID, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { identityFromClaims } from '../shared/identity.ts';

// Generated bindings use extensionless TS imports; use the real client SDK.
registerHooks({ resolve(specifier, context, nextResolve) {
  try { return nextResolve(specifier, context); }
  catch (error) {
    if (specifier.startsWith('.')) return nextResolve(`${specifier}.ts`, context);
    throw error;
  }
} });
const { DbConnection } = await import('../client/src/module_bindings/index.ts');

const { STDB_URL: BASE, STDB_DB: DB, STDB_OWNER_TOKEN: OWNER, MCP_ORIGIN, BROWSER_ISSUER, APP_ORIGINS, STDB_TEST_ISSUER_KEY: KEY_FILE } = process.env;
if (!BASE || !DB || !OWNER || DB === 'redcrayon' || !MCP_ORIGIN || !BROWSER_ISSUER || !APP_ORIGINS || !KEY_FILE) {
  throw new Error('run through scripts/stdb-test.sh with an isolated database and test issuers');
}
const APP = APP_ORIGINS.split(',')[0], OURS = `${MCP_ORIGIN}/agent-id`;
const RUN = randomBytes(6).toString('hex');
const named = name => `${name}-${RUN}`;
const token = () => randomBytes(16).toString('hex');
const id = who => ({ __identity__: `0x${who.identity}` });

// Keep the issuer key stable: SpacetimeDB caches its JWKS between suites.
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
const hex = value => String(Array.isArray(value) ? value[0] : value.__identity__).replace(/^0x/, '').toLowerCase();
const agent = () => as(OURS, `agent:user_${randomUUID()}`, { aud: 'redcrayon-db' });
const service = as(OURS, 'service:folder-tests', { aud: 'redcrayon-db' });
before(async () => {
  if (!(await sql(OWNER, 'SELECT * FROM service_account')).some(row => hex(row.identity) === service.identity)) {
    await sql(OWNER, `INSERT INTO service_account (identity, label) VALUES (0x${service.identity}, 'folder-tests')`);
  }
});
const camel = value => value.replace(/_([a-z])/g, (_m, c) => c.toUpperCase());

async function call(who, reducer, args = []) {
  const response = await fetch(`${BASE}/v1/database/${DB}/call/${reducer}`, {
    method: 'POST', headers: { Authorization: `Bearer ${who.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args, (_key, value) => typeof value === 'bigint' ? JSON.rawJSON(value.toString()) : value),
  });
  return { status: response.status, text: await response.text() };
}
async function ok(who, reducer, args = []) {
  const response = await call(who, reducer, args);
  assert.equal(response.status, 200, `${reducer} should succeed: ${response.status} ${response.text}`);
}
async function denied(who, reducer, args, pattern) {
  const response = await call(who, reducer, args);
  assert.equal(response.status, 530, `${reducer} should reject: ${response.status} ${response.text}`);
  assert.match(response.text, pattern);
}
async function sql(who, query) {
  const response = await fetch(`${BASE}/v1/database/${DB}/sql`, {
    method: 'POST', headers: { Authorization: `Bearer ${typeof who === 'string' ? who : who.token}`, 'Content-Type': 'text/plain' }, body: query,
  });
  const text = await response.text();
  assert.equal(response.status, 200, `sql ${response.status}: ${text} (${query})`);
  const [result] = JSON.parse(text);
  const columns = result.schema.elements.map(column => camel(column.name?.some ?? column.name));
  return result.rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index]])));
}
const rows = (who, view) => sql(who, `SELECT * FROM ${view}`);
const permission = async (who, boardId) => (await sql(who, `SELECT * FROM my_board_permissions WHERE board_id = ${boardId}`))[0];
async function workspace(who, label) {
  const name = named(label);
  await ok(who, 'create_workspace', [name]);
  return (await rows(who, 'my_workspaces')).find(row => row.name === name).id;
}
async function member(who, workspaceId, target, role = 'member') {
  // Direct membership edits identify a person who has already signed in; newcomers use invitations.
  await rows(target, 'my_workspaces');
  await ok(who, 'set_workspace_member', [workspaceId, id(target), role]);
}
async function board(who, workspaceId, label) {
  const name = named(label);
  await ok(who, 'create_workspace_board', [workspaceId, name, token()]);
  return (await rows(who, 'my_boards')).find(row => row.name === name).boardId;
}
async function team(who, workspaceId, ...members) {
  const name = named(`team-${randomUUID()}`);
  await ok(who, 'create_workspace_team', [workspaceId, name]);
  const teamId = (await rows(who, 'my_workspace_teams')).find(row => row.name === name).id;
  for (const m of members) await ok(who, 'set_workspace_team_member', [teamId, id(m), true]);
  return teamId;
}

async function folder(creator, workspaceId, { parentId = 0, defaultRole = 'none' } = {}) {
  const name = named(`folder-${randomUUID()}`);
  await ok(creator, 'create_folder', [workspaceId, parentId, name]);
  const folderId = (await sql(OWNER, `SELECT * FROM folder WHERE name = '${name}'`))[0].id;
  if (defaultRole !== 'none') await sql(OWNER, `UPDATE folder SET default_role = '${defaultRole}' WHERE id = ${folderId}`);
  return folderId;
}
// An id of 0 takes the next value of the table's sequence.
const place = (boardId, folderId) => sql(OWNER, `INSERT INTO board_folder (board_id, folder_id) VALUES (${boardId}, ${folderId})`);
const grant = (folderId, who, role) => sql(OWNER, `INSERT INTO folder_grant (id, folder_id, member, role) VALUES (0, ${folderId}, 0x${who.identity}, '${role}')`);
const teamGrant = (folderId, teamId, role) => sql(OWNER, `INSERT INTO folder_team_grant (id, folder_id, team_id, role) VALUES (0, ${folderId}, ${teamId}, '${role}')`);

test('a folder grant reaches the boards inside it', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-grant');
  await member(owner, W, m);
  const B = await board(owner, W, 'in-folder');
  assert.equal(await permission(m, B), undefined, 'a private board is hidden before any folder grant');
  const F = await folder(owner, W);
  await place(B, F);
  await grant(F, m, 'viewer');
  const p = await permission(m, B);
  assert.deepEqual([p?.role, p?.canEdit], ['viewer', false]);
});

test('strongest wins across levels', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-levels');
  await member(owner, W, m);
  const B = await board(owner, W, 'deep');
  const P = await folder(owner, W), F = await folder(owner, W, { parentId: P });
  await place(B, F);
  await grant(F, m, 'viewer');
  await teamGrant(P, await team(owner, W, m), 'editor');
  const p = await permission(m, B);
  assert.deepEqual([p?.role, p?.canEdit], ['editor', true], 'a team editor grant on the parent beats a viewer grant on the folder');
});

test('a guest gets a folder member grant but not a folder default or team grant', async () => {
  const owner = person(), g = person();
  const W = await workspace(owner, 'folder-guest');
  await member(owner, W, g, 'guest');
  const B = await board(owner, W, 'guest-folder');
  const F = await folder(owner, W, { defaultRole: 'editor' });
  await place(B, F);
  // Teams refuse guests; a stale team row must still grant nothing.
  const T = await team(owner, W);
  await sql(OWNER, `INSERT INTO workspace_team_member (id, team_id, member) VALUES (0, ${T}, 0x${g.identity})`);
  await teamGrant(F, T, 'editor');
  assert.equal(await permission(g, B), undefined, 'a folder default and a team grant do not reach a guest');
  await grant(F, g, 'viewer');
  assert.equal((await permission(g, B))?.role, 'viewer');
});

test('a placement that points at another workspace grants nothing', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-stale'), W2 = await workspace(owner, 'folder-stale-other');
  await member(owner, W, m);
  await member(owner, W2, m);
  const B = await board(owner, W, 'stale');
  const X = await folder(owner, W2, { defaultRole: 'editor' });
  await grant(X, m, 'editor');
  await place(B, X);
  assert.equal(await permission(m, B), undefined);
});

test('a branch follows its base board', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-branch');
  await member(owner, W, m);
  const B = await board(owner, W, 'branch-base');
  const F = await folder(owner, W);
  await place(B, F);
  await grant(F, m, 'viewer');
  await ok(owner, 'create_architecture_proposal', [B, named('branch'), token()]);
  const BR = (await rows(owner, 'my_boards')).find(row => row.name === named('branch')).boardId;
  assert.equal((await permission(m, BR))?.role, 'viewer', 'the branch reads its folder through the base board');
  await sql(OWNER, `DELETE FROM board_folder WHERE board_id = ${B}`);
  assert.equal(await permission(m, B), undefined);
  assert.equal(await permission(m, BR), undefined);
});

test('a guest cannot create a folder', async () => {
  const owner = person(), g = person();
  const W = await workspace(owner, 'folder-guest-create');
  await member(owner, W, g, 'guest');
  await denied(g, 'create_folder', [W, 0, named('guest-folder')], /folder rule: guests/);
  const P = await folder(owner, W);
  await grant(P, g, 'editor');
  await denied(g, 'create_folder', [W, P, named('guest-child')], /folder rule: guests/);
});

test('a workspace holds at most 100 folders', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-cap');
  for (let n = 0; n < 99; n++) await ok(owner, 'create_folder', [W, 0, named(`cap-${n}`)]);
  const last = await folder(owner, W);
  await denied(owner, 'create_folder', [W, 0, named('one-too-many')], /folder rule: a workspace holds at most 100 folders/);
  await ok(owner, 'delete_folder', [last]);
  await ok(owner, 'create_folder', [W, 0, named('fits-again')]);
});

test('a folder manager with no role above sees the folders above a board filed in it', async () => {
  const owner = person(), mgr = person();
  const W = await workspace(owner, 'folder-manager-above');
  await member(owner, W, mgr);
  const P = await folder(owner, W), F = await folder(owner, W, { parentId: P });
  await ok(owner, 'set_folder_member', [F, id(mgr), 'manager']);
  assert.deepEqual(await myFolders(mgr, W), { [F]: 'manager' }, 'an empty folder reveals nothing above it');
  const B = await board(owner, W, 'in-managed-folder');
  await ok(owner, 'move_board_to_folder', [B, F]);
  assert.deepEqual(await myFolders(mgr, W), { [P]: '', [F]: 'manager' });
});

test('a team manager grant on a board shows the folders above it', async () => {
  const owner = person(), mgr = person();
  const W = await workspace(owner, 'team-manager-above');
  await member(owner, W, mgr);
  const P = await folder(owner, W), B = await board(owner, W, 'team-managed');
  await ok(owner, 'move_board_to_folder', [B, P]);
  const T = await team(owner, W, mgr);
  await ok(owner, 'set_workspace_board_team', [B, T, 'manager']);
  assert.deepEqual(await myFolders(mgr, W), { [P]: '' });
});

test('a sixth nested level is refused', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-depth');
  let parentId = 0;
  for (let level = 1; level <= 5; level++) parentId = await folder(owner, W, { parentId });
  await denied(owner, 'create_folder', [W, parentId, named('too-deep')], /folder rule: folders nest at most 5 levels deep/);
});

const count = async (table, where) => (await sql(OWNER, `SELECT * FROM ${table} WHERE ${where}`)).length;
const folderRow = async folderId => (await sql(OWNER, `SELECT * FROM folder WHERE id = ${folderId}`))[0];
const placement = async boardId => (await sql(OWNER, `SELECT * FROM board_folder WHERE board_id = ${boardId}`))[0]?.folderId;
const tag = (table, column, rowId) => sql(OWNER, `INSERT INTO ${table} (id, ${column}, tag) VALUES (0, ${rowId}, 'kept-${RUN}')`);

test('folder roles gate each reducer', async () => {
  const owner = person(), v = person(), e = person(), m = person(), outsider = person(), other = person();
  const W = await workspace(owner, 'folder-gates'), W2 = await workspace(owner, 'folder-gates-other');
  for (const who of [v, e, m]) await member(owner, W, who);
  await member(owner, W2, other);
  const F = await folder(owner, W), G = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(v), 'viewer']);
  await ok(owner, 'set_folder_member', [F, id(e), 'editor']);
  await ok(owner, 'set_folder_member', [F, id(m), 'manager']);
  const T = await team(owner, W), T2 = await team(owner, W2);

  await denied(agent(), 'rename_folder', [F, named('agent')], /folder rule: sign in with a human account/);
  await denied(outsider, 'rename_folder', [F, named('outsider')], /folder rule: folder is unavailable/);
  await denied(v, 'rename_folder', [F, named('viewer')], /folder rule: only a folder editor can rename it/);
  await denied(v, 'create_folder', [W, F, named('viewer-child')], /folder rule: only a folder editor can add to it/);
  await denied(v, 'create_folder_board', [F, named('viewer-board'), token()], /folder rule: only a folder editor can add boards to it/);
  await ok(e, 'rename_folder', [F, named('renamed')]);
  assert.equal((await folderRow(F)).name, named('renamed'));
  await denied(e, 'rename_folder', [F, ' '], /folder rule:/);
  await denied(e, 'set_folder_access', [F, 'viewer'], /folder rule: only a folder manager can change its access/);
  await denied(e, 'set_folder_member', [F, id(v), 'editor'], /folder rule: only a folder manager can change its access/);
  await denied(e, 'set_folder_team', [F, T, 'viewer'], /folder rule: only a folder manager can change its access/);
  await denied(e, 'move_folder', [F, 0], /folder rule: only a folder manager can move it/);
  await denied(e, 'delete_folder', [F], /folder rule: only a folder manager can delete it/);

  await denied(m, 'set_folder_access', [F, 'manager'], /folder rule: workspace access must be none, viewer or editor/);
  await denied(m, 'set_folder_member', [F, id(v), 'owner'], /folder rule: folder role must be viewer, editor or manager/);
  await denied(m, 'set_folder_member', [F, id(outsider), 'viewer'], /folder rule: invite this person to the workspace first/);
  await denied(m, 'set_folder_team', [F, T2, 'viewer'], /folder rule: folder and team must belong to the same workspace/);
  await ok(m, 'set_folder_access', [F, 'viewer']);
  assert.equal((await folderRow(F)).defaultRole, 'viewer');
  await ok(m, 'set_folder_member', [F, id(v), 'editor']);
  assert.deepEqual((await sql(OWNER, `SELECT * FROM folder_grant WHERE folder_id = ${F} AND member = 0x${v.identity}`)).map(g => g.role), ['editor'], 'a new grant replaces the old one');
  await ok(m, 'set_folder_member', [F, id(v), '']);
  assert.equal(await count('folder_grant', `folder_id = ${F} AND member = 0x${v.identity}`), 0);
  await ok(m, 'set_folder_team', [F, T, 'editor']);
  assert.equal(await count('folder_team_grant', `folder_id = ${F} AND team_id = ${T}`), 1);
  await ok(m, 'set_folder_team', [F, T, '']);
  assert.equal(await count('folder_team_grant', `folder_id = ${F} AND team_id = ${T}`), 0);

  await denied(m, 'move_folder', [F, G], /folder rule: parent folder is unavailable/);
  const X = await folder(other, W2);
  await denied(owner, 'move_folder', [F, X], /folder rule: parent folder is unavailable/);
  await ok(owner, 'set_folder_member', [G, id(m), 'editor']);
  await ok(m, 'move_folder', [F, G]);
  assert.equal((await folderRow(F)).parentId, G);
  await ok(m, 'move_folder', [F, 0]);
  await ok(m, 'delete_folder', [F]);
  assert.equal(await folderRow(F), undefined);

  const own = person();
  await ok(own, 'ensure_personal_workspace');
  const P = (await rows(own, 'my_workspaces')).find(row => row.personal).id;
  await ok(own, 'create_folder', [P, 0, named('personal')]);
  const PF = (await sql(OWNER, `SELECT * FROM folder WHERE name = '${named('personal')}'`))[0].id;
  await denied(own, 'set_folder_team', [PF, T, 'viewer'], /folder rule: share folders with teams in a shared workspace/);
});

test('moving a board out removes inherited access; moving in adds it', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-move-board');
  await member(owner, W, m);
  const B = await board(owner, W, 'mover'), F = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
  assert.equal(await permission(m, B), undefined);
  await ok(owner, 'move_board_to_folder', [B, F]);
  assert.equal((await permission(m, B))?.role, 'viewer');
  await ok(owner, 'move_board_to_folder', [B, 0]);
  assert.equal(await placement(B), undefined);
  assert.equal(await permission(m, B), undefined);
  await ok(owner, 'move_board_to_folder', [B, F]);
  assert.equal((await permission(m, B))?.role, 'viewer');
});

test('a board editor cannot move a board; a manager without editor on the destination cannot', async () => {
  const owner = person(), e = person(), mgr = person();
  const W = await workspace(owner, 'folder-move-auth'), W2 = await workspace(owner, 'folder-move-auth-other');
  await member(owner, W, e);
  await member(owner, W, mgr);
  const B = await board(owner, W, 'guarded'), F = await folder(owner, W), G = await folder(owner, W), X = await folder(owner, W2);
  await ok(owner, 'set_workspace_board_member', [B, id(e), 'editor']);
  await ok(owner, 'set_folder_member', [F, id(e), 'manager']);
  await denied(e, 'move_board_to_folder', [B, F], /folder rule: only a board manager can move it/);
  await ok(owner, 'set_workspace_board_member', [B, id(mgr), 'manager']);
  await ok(owner, 'set_folder_member', [G, id(mgr), 'viewer']);
  await denied(mgr, 'move_board_to_folder', [B, G], /folder rule: only a folder editor can add to it/);
  await denied(mgr, 'move_board_to_folder', [B, F], /folder rule: parent folder is unavailable/);
  await denied(owner, 'move_board_to_folder', [B, X], /folder rule: parent folder is unavailable/);
  assert.equal(await placement(B), undefined);
  await ok(owner, 'set_folder_member', [G, id(mgr), 'editor']);
  await ok(mgr, 'move_board_to_folder', [B, G]);
  assert.equal(await placement(B), G);
});

test('a branch cannot be moved', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-branch-move');
  const B = await board(owner, W, 'branch-move-base'), F = await folder(owner, W);
  await ok(owner, 'create_architecture_proposal', [B, named('branch-move'), token()]);
  const BR = (await rows(owner, 'my_boards')).find(row => row.name === named('branch-move')).boardId;
  await denied(owner, 'move_board_to_folder', [BR, F], /folder rule: a branch stays with its board/);
  await ok(owner, 'move_board_to_folder', [B, F]);
  assert.equal(await placement(BR), undefined, 'the branch follows its base without a row of its own');
});

test('deleting a folder keeps its boards and lifts them to the parent', async () => {
  const owner = person(), m = person(), n = person();
  const W = await workspace(owner, 'folder-delete');
  await member(owner, W, m);
  await member(owner, W, n);
  const P = await folder(owner, W), F = await folder(owner, W, { parentId: P }), C = await folder(owner, W, { parentId: F });
  const B = await board(owner, W, 'lifted');
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_member', [P, id(m), 'viewer']);
  await ok(owner, 'set_folder_member', [F, id(n), 'editor']);
  await ok(owner, 'set_folder_team', [F, await team(owner, W, n), 'editor']);
  await tag('folder_tag', 'folder_id', F);
  await ok(owner, 'delete_folder', [F]);
  assert.equal(await folderRow(F), undefined);
  assert.equal(await placement(B), P);
  assert.equal((await folderRow(C)).parentId, P);
  for (const table of ['folder_grant', 'folder_team_grant', 'folder_tag']) assert.equal(await count(table, `folder_id = ${F}`), 0, `${table} rows go with the folder`);
  assert.equal((await permission(m, B))?.role, 'viewer', 'the parent grant still reaches the lifted board');
  assert.equal(await permission(n, B), undefined, 'the deleted folder grant no longer does');
  await ok(owner, 'delete_folder', [P]);
  assert.equal(await placement(B), undefined, 'a root folder sends its boards to the root');
  assert.equal((await folderRow(C)).parentId, 0);
  assert.equal((await rows(owner, 'my_boards')).some(row => row.boardId === B), true);
});

test('a folder cannot be moved into its own subtree or past depth 5', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-move-tree');
  const A = await folder(owner, W), B = await folder(owner, W, { parentId: A }), C = await folder(owner, W, { parentId: B });
  await denied(owner, 'move_folder', [A, C], /folder rule: a folder cannot move inside itself/);
  await denied(owner, 'move_folder', [A, A], /folder rule: a folder cannot move inside itself/);
  const D = [await folder(owner, W)];
  for (let level = 2; level <= 4; level++) D.push(await folder(owner, W, { parentId: D.at(-1) }));
  const X = await folder(owner, W);
  await folder(owner, W, { parentId: X });
  await denied(owner, 'move_folder', [X, D[3]], /folder rule: folders nest at most 5 levels deep/);
  await ok(owner, 'move_folder', [X, D[2]]);
  assert.equal((await folderRow(X)).parentId, D[2]);
});

test('moving a board to another workspace drops its placement and tags', async () => {
  const owner = person(), m = person();
  const W1 = await workspace(owner, 'folder-ws-move'), W2 = await workspace(owner, 'folder-ws-move-other');
  await member(owner, W1, m);
  await member(owner, W2, m);
  const B = await board(owner, W1, 'traveller'), F = await folder(owner, W1);
  await ok(owner, 'set_folder_member', [F, id(m), 'editor']);
  await ok(owner, 'move_board_to_folder', [B, F]);
  await tag('board_tag', 'board_id', B);
  assert.equal((await permission(m, B))?.role, 'editor');
  await ok(owner, 'move_board_to_workspace', [B, W2]);
  assert.equal(await placement(B), undefined);
  assert.equal(await count('board_tag', `board_id = ${B}`), 0);
  await ok(owner, 'move_board_to_workspace', [B, W1]);
  assert.equal(await permission(m, B), undefined, 'the old folder grant does not come back');
});

test('deleting a board drops its placement and tags', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-board-delete');
  const B = await board(owner, W, 'doomed'), F = await folder(owner, W);
  await ok(owner, 'move_board_to_folder', [B, F]);
  await tag('board_tag', 'board_id', B);
  await ok(owner, 'delete_board', [B]);
  assert.equal(await placement(B), undefined);
  assert.equal(await count('board_tag', `board_id = ${B}`), 0);
});

test('demoting a member to guest drops their folder grants and keeps board grants', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-demote');
  await member(owner, W, m);
  const B = await board(owner, W, 'demote'), F = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(m), 'editor']);
  await ok(owner, 'set_workspace_board_member', [B, id(m), 'editor']);
  await ok(owner, 'set_workspace_member', [W, id(m), 'guest']);
  assert.equal(await count('folder_grant', `member = 0x${m.identity}`), 0);
  assert.equal(await count('workspace_board_grant', `board_id = ${B} AND member = 0x${m.identity}`), 1);
});

test('removing a member or deleting a team drops their folder grants', async () => {
  const owner = person(), m = person(), n = person();
  const W = await workspace(owner, 'folder-remove');
  await member(owner, W, m);
  await member(owner, W, n);
  const F = await folder(owner, W), T = await team(owner, W, n);
  await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
  await ok(owner, 'set_folder_team', [F, T, 'viewer']);
  await ok(owner, 'set_workspace_member', [W, id(m), '']);
  assert.equal(await count('folder_grant', `member = 0x${m.identity}`), 0);
  await ok(owner, 'delete_workspace_team', [T]);
  assert.equal(await count('folder_team_grant', `team_id = ${T}`), 0);
});

test('a guest with folder editor cannot create a board or a folder', async () => {
  const owner = person(), g = person(), e = person(), v = person(), none = person();
  const W = await workspace(owner, 'folder-guest-board');
  await member(owner, W, g, 'guest');
  await member(owner, W, e);
  await member(owner, W, v);
  await member(owner, W, none);
  const F = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(g), 'editor']);
  await ok(owner, 'set_folder_member', [F, id(e), 'editor']);
  await ok(owner, 'set_folder_member', [F, id(v), 'viewer']);
  await denied(g, 'create_folder_board', [F, named('guest-board'), token()], /folder rule: guests cannot create boards/);
  await denied(g, 'create_folder', [W, F, named('guest-sub')], /folder rule: guests/);
  // A plain member needs editor on the parent; one with no role cannot tell it exists.
  await denied(v, 'create_folder', [W, F, named('viewer-sub')], /folder rule: only a folder editor can add to it/);
  await denied(none, 'create_folder', [W, F, named('none-sub')], /folder rule: parent folder is unavailable/);
  const key = token();
  await ok(e, 'create_folder_board', [F, named('editor-board'), key]);
  await ok(e, 'create_folder_board', [F, named('editor-board'), key]);
  const B = (await rows(e, 'my_boards')).filter(row => row.name === named('editor-board'));
  assert.equal(B.length, 1, 'a retry creates nothing new');
  assert.equal(await placement(B[0].boardId), F);
  assert.equal((await permission(v, B[0].boardId))?.role, 'viewer', 'the new board inherits the folder');
  await ok(owner, 'set_workspace_board_member', [B[0].boardId, id(g), 'manager']);
  await denied(g, 'move_board_to_folder', [B[0].boardId, 0], /folder rule: guests cannot file at the workspace root/);
});

test('a history is filed as one unit', async () => {
  const owner = person(), m = person(), mgr = person();
  const W = await workspace(owner, 'folder-history'), W2 = await workspace(owner, 'folder-history-other');
  await member(owner, W, m);
  await member(owner, W, mgr);
  const key = token(), sha = 'e'.repeat(40), sha2 = 'f'.repeat(40);
  await ok(owner, 'create_workspace_architecture_history', [W, named('history'), 'https://github.com/acme/folders', JSON.stringify([{ ref: 'main', sha }, { ref: 'next', sha: sha2 }]), key]);
  const H = (await rows(owner, 'my_architecture_histories')).find(row => row.requestKey === key).id;
  const graph = JSON.stringify({ nodes: [{ key: 'service:folders', label: 'Folders', sublabel: '', kind: 'service' }], edges: [], files: [] });
  await ok(service, 'publish_architecture_snapshot', [H, 0, 'main', sha, graph]);
  await ok(service, 'publish_architecture_snapshot', [H, 1, 'next', sha2, graph]);
  const [V0, V1] = (await sql(OWNER, `SELECT * FROM architecture_version WHERE history_id = ${H}`)).sort((a, b) => a.index - b.index).map(v => v.boardId);
  const F = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
  await ok(owner, 'set_folder_member', [F, id(mgr), 'editor']);
  await ok(owner, 'set_workspace_board_member', [V0, id(mgr), 'manager']);
  await denied(mgr, 'move_board_to_folder', [V0, F], /folder rule: only a board manager can move it/);
  await ok(owner, 'move_board_to_folder', [V0, F]);
  assert.equal(await count('history_folder', `history_id = ${H} AND folder_id = ${F}`), 1);
  assert.equal(await placement(V0), undefined, 'a snapshot is filed through its history');
  assert.equal((await permission(m, V0))?.role, 'viewer');
  assert.equal((await permission(m, V1))?.role, 'viewer', 'every snapshot of the history moved with it');
  assert.deepEqual([await folderOf(m, V0), await folderOf(m, V1)], [F, F], 'my_board_folders names the history\'s folder');
  await ok(owner, 'move_board_to_workspace', [V0, W2]);
  assert.equal(await count('history_folder', `history_id = ${H}`), 0, 'a workspace move drops the history placement');
  const F2 = await folder(owner, W2);
  await ok(owner, 'move_board_to_folder', [V1, F2]);
  await ok(owner, 'delete_architecture_history', [H]);
  assert.equal(await count('history_folder', `history_id = ${H}`), 0, 'deleting the history drops its placement');
});

test('a workspace admin can rename, share and delete a folder a member created', async () => {
  const owner = person(), admin = person(), m = person(), n = person();
  const W = await workspace(owner, 'folder-admin');
  await member(owner, W, admin, 'admin');
  await member(owner, W, m);
  await member(owner, W, n);
  const F = await folder(m, W);
  await ok(admin, 'rename_folder', [F, named('admin-renamed')]);
  assert.equal((await folderRow(F)).name, named('admin-renamed'));
  await ok(admin, 'set_folder_member', [F, id(n), 'viewer']);
  assert.equal(await count('folder_grant', `folder_id = ${F} AND member = 0x${n.identity}`), 1);
  await ok(admin, 'delete_folder', [F]);
  assert.equal(await folderRow(F), undefined);
});

test('a branch follows its base board when the base is moved', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-branch-follow');
  await member(owner, W, m);
  const B = await board(owner, W, 'follow-base'), F = await folder(owner, W);
  await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
  await ok(owner, 'create_architecture_proposal', [B, named('follow-branch'), token()]);
  const BR = (await rows(owner, 'my_boards')).find(row => row.name === named('follow-branch')).boardId;
  assert.equal(await permission(m, BR), undefined);
  await ok(owner, 'move_board_to_folder', [B, F]);
  assert.equal((await permission(m, BR))?.role, 'viewer');
  await ok(owner, 'move_board_to_folder', [B, 0]);
  assert.equal(await permission(m, BR), undefined);
});

function connect(who, queries) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('folder subscription timed out')), 10000);
    DbConnection.builder().withUri(BASE).withDatabaseName(DB).withToken(who.token)
      .onConnect(connection => connection.subscriptionBuilder().onApplied(() => { clearTimeout(timeout); resolve(connection); })
        .onError((_ctx, error) => { clearTimeout(timeout); connection.disconnect(); reject(error); }).subscribe(queries))
      .onConnectError((_ctx, error) => { clearTimeout(timeout); reject(error); })
      .build();
  });
}
async function waitFor(predicate, message) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, message);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test('a folder grant reaches a live subscription without reconnecting', async () => {
  const owner = person(), m = person();
  const W = await workspace(owner, 'folder-live');
  await member(owner, W, m);
  const B = await board(owner, W, 'live'), F = await folder(owner, W);
  await ok(owner, 'move_board_to_folder', [B, F]);
  const tab = await connect(m, ['SELECT * FROM my_board_permissions']);
  try {
    const sees = () => [...tab.db.myBoardPermissions.iter()].some(row => row.boardId === BigInt(B));
    assert.equal(sees(), false);
    await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
    await waitFor(sees, 'the folder grant arrives on the open subscription');
    await ok(owner, 'set_folder_member', [F, id(m), '']);
    await waitFor(() => !sees(), 'removing the folder grant removes the row on the open subscription');
  } finally { tab.disconnect(); }
});

const where = async (who, view, column, rowId) => sql(who, `SELECT * FROM ${view} WHERE ${column} = ${rowId}`);
const tagsOf = async (who, view, column, rowId) => (await where(who, view, column, rowId)).map(row => row.tag).sort();
const myFolders = async (who, W) => Object.fromEntries((await rows(who, 'my_folders')).filter(row => row.workspaceId === W).map(row => [row.id, row.role]));
const folderOf = async (who, boardId) => (await where(who, 'my_board_folders', 'board_id', boardId))[0]?.folderId;

test('tags are normalized, replaced as a set and capped at 10', async () => {
  const owner = person();
  const W = await workspace(owner, 'tags');
  const B = await board(owner, W, 'tagged'), F = await folder(owner, W);
  await ok(owner, 'set_board_tags', [B, ['PCI', 'pci', ' #q4']]);
  assert.deepEqual(await tagsOf(owner, 'my_board_tags', 'board_id', B), ['pci', 'q4']);
  await ok(owner, 'set_board_tags', [B, ['edge']]);
  assert.deepEqual(await tagsOf(owner, 'my_board_tags', 'board_id', B), ['edge'], 'a new set replaces the old one');
  const eleven = Array.from({ length: 11 }, (_, i) => `t${i}`);
  await denied(owner, 'set_board_tags', [B, eleven], /tag rule: use at most 10 tags/);
  await denied(owner, 'set_board_tags', [B, ['x'.repeat(33)]], /tag rule: use a tag of 1–32 characters/);
  await denied(owner, 'set_board_tags', [B, ['  ']], /tag rule:/);
  assert.deepEqual(await tagsOf(owner, 'my_board_tags', 'board_id', B), ['edge'], 'a refused set changes nothing');
  await ok(owner, 'set_board_tags', [B, eleven.slice(0, 10)]);
  assert.equal((await tagsOf(owner, 'my_board_tags', 'board_id', B)).length, 10);
  await ok(owner, 'set_board_tags', [B, []]);
  assert.deepEqual(await tagsOf(owner, 'my_board_tags', 'board_id', B), []);
  await ok(owner, 'set_folder_tags', [F, ['Payments', 'payments', '#Q4']]);
  assert.deepEqual(await tagsOf(owner, 'my_folder_tags', 'folder_id', F), ['payments', 'q4']);
  await denied(owner, 'set_folder_tags', [F, eleven], /tag rule: use at most 10 tags/);
  assert.deepEqual(await tagsOf(owner, 'my_folder_tags', 'folder_id', F), ['payments', 'q4']);
});

test('a viewer cannot tag; an editor can', async () => {
  const owner = person(), v = person(), e = person(), outsider = person(), a = agent();
  const W = await workspace(owner, 'tag-gates');
  await member(owner, W, v);
  await member(owner, W, e);
  const B = await board(owner, W, 'tag-gates'), F = await folder(owner, W);
  await ok(owner, 'set_workspace_board_member', [B, id(v), 'viewer']);
  await ok(owner, 'set_workspace_board_member', [B, id(e), 'editor']);
  await ok(owner, 'set_folder_member', [F, id(v), 'viewer']);
  await ok(owner, 'set_folder_member', [F, id(e), 'editor']);
  await denied(a, 'set_board_tags', [B, ['x']], /tag rule: sign in with a human account/);
  await denied(outsider, 'set_board_tags', [B, ['x']], /tag rule: board is unavailable/);
  await denied(v, 'set_board_tags', [B, ['x']], /tag rule: only a board editor can tag it/);
  await ok(e, 'set_board_tags', [B, ['ok']]);
  await denied(outsider, 'set_folder_tags', [F, ['x']], /folder rule: folder is unavailable/);
  await denied(v, 'set_folder_tags', [F, ['x']], /folder rule: only a folder editor can tag it/);
  await ok(e, 'set_folder_tags', [F, ['ok']]);
  assert.deepEqual(await tagsOf(v, 'my_board_tags', 'board_id', B), ['ok'], 'a viewer reads board tags');
  assert.deepEqual(await tagsOf(v, 'my_folder_tags', 'folder_id', F), ['ok'], 'a viewer reads folder tags');
});

test('a link visitor sees no tags', async () => {
  const owner = person(), m = person(), visitor = person(), a = agent();
  const W = await workspace(owner, 'tag-link');
  await member(owner, W, m);
  const B = await board(owner, W, 'tag-link');
  await ok(owner, 'set_workspace_board_access', [B, 'viewer']);
  await ok(owner, 'set_board_tags', [B, ['internal']]);
  const share = token();
  await ok(owner, 'set_link_share', [B, 'edit', share]);
  await ok(visitor, 'open_shared_link', [share]);
  assert.ok((await rows(visitor, 'my_boards')).some(row => row.boardId === B), 'the visitor reads the board');
  assert.deepEqual(await tagsOf(visitor, 'my_board_tags', 'board_id', B), []);
  await denied(visitor, 'set_board_tags', [B, ['x']], /tag rule: board is unavailable/);
  await ok(service, 'link_hosted_agent', [id(a), id(owner)]);
  await ok(owner, 'grant_agent_board', [B, id(a)]);
  assert.deepEqual(await tagsOf(a, 'my_board_tags', 'board_id', B), [], 'an agent sees no tags');
  assert.deepEqual(await tagsOf(service, 'my_board_tags', 'board_id', B), [], 'a service account sees no tags');
  assert.deepEqual(await tagsOf(m, 'my_board_tags', 'board_id', B), ['internal'], 'a workspace member who reads the board does');
});

test('my_folders lists what I have a role on, with that role', async () => {
  const owner = person(), m = person(), v = person(), g = person();
  const W = await workspace(owner, 'my-folders');
  await member(owner, W, m);
  await member(owner, W, v);
  await member(owner, W, g, 'guest');
  const P = await folder(owner, W), C = await folder(owner, W, { parentId: P }), D = await folder(owner, W, { defaultRole: 'viewer' }), X = await folder(owner, W);
  await ok(owner, 'set_folder_member', [P, id(m), 'editor']);
  await ok(owner, 'set_folder_member', [C, id(g), 'viewer']);
  assert.deepEqual(await myFolders(owner, W), { [P]: 'manager', [C]: 'manager', [D]: 'manager', [X]: 'manager' });
  assert.deepEqual(await myFolders(m, W), { [P]: 'editor', [C]: 'editor', [D]: 'viewer' }, 'a grant reaches the folders below; the default reaches members');
  assert.deepEqual(await myFolders(v, W), { [D]: 'viewer' });
  assert.deepEqual(await myFolders(g, W), { [C]: 'viewer' }, 'a guest gets direct grants only');
  const row = (await where(m, 'my_folders', 'id', C))[0];
  assert.deepEqual([row.workspaceId, row.parentId, row.defaultRole, row.role], [W, P, 'none', 'editor']);
  assert.equal(row.name.startsWith('folder-'), true);
});

test('a board manager with no folder role sees the folders above the board and their grants', async () => {
  const owner = person(), mgr = person(), n = person();
  const W = await workspace(owner, 'manager-folders');
  await member(owner, W, mgr);
  await member(owner, W, n);
  const P = await folder(owner, W), F = await folder(owner, W, { parentId: P }), S = await folder(owner, W);
  const B = await board(owner, W, 'managed');
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_member', [F, id(n), 'viewer']);
  const T = await team(owner, W, n);
  await ok(owner, 'set_folder_team', [P, T, 'viewer']);
  await ok(owner, 'set_folder_team', [S, T, 'viewer']);
  await ok(owner, 'set_folder_tags', [F, ['above']]);
  assert.deepEqual(await myFolders(mgr, W), {});
  await ok(owner, 'set_workspace_board_member', [B, id(mgr), 'manager']);
  assert.deepEqual(await myFolders(mgr, W), { [P]: '', [F]: '' });
  const grants = (await rows(mgr, 'my_folder_grants')).filter(g => [P, F, S].includes(g.folderId));
  assert.deepEqual(grants.map(g => `${g.folderId}:${g.role}`).sort(), [`${F}:manager`, `${F}:viewer`, `${P}:manager`].sort());
  assert.deepEqual((await rows(mgr, 'my_folder_team_grants')).filter(g => [P, F, S].includes(g.folderId)).map(g => g.folderId), [P]);
  assert.deepEqual(await tagsOf(mgr, 'my_folder_tags', 'folder_id', F), [], 'folder tags need a folder role');
  assert.equal(await folderOf(mgr, B), F);
  await ok(owner, 'set_workspace_board_member', [B, id(mgr), 'editor']);
  assert.deepEqual(await myFolders(mgr, W), {}, 'a board editor does not see the folders above');
  assert.equal((await rows(mgr, 'my_folder_grants')).some(g => [P, F].includes(g.folderId)), false);
  assert.equal(await folderOf(mgr, B), undefined);
});

test('a member with no access sees neither the folder nor its grants nor its tags', async () => {
  const owner = person(), m = person(), other = person(), a = agent();
  const W = await workspace(owner, 'hidden-folder');
  await workspace(other, 'hidden-folder-other');
  await member(owner, W, m);
  const F = await folder(owner, W), B = await board(owner, W, 'hidden');
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_team', [F, await team(owner, W), 'viewer']);
  await ok(owner, 'set_folder_tags', [F, ['hidden']]);
  await ok(owner, 'set_board_tags', [B, ['hidden']]);
  await ok(service, 'link_hosted_agent', [id(a), id(owner)]);
  await ok(owner, 'grant_agent_board', [B, id(a)]);
  const assigned = await call(owner, 'set_workspace_member', [W, id(a), 'member']);
  assert.ok([200, 530].includes(assigned.status), `agent membership: ${assigned.status} ${assigned.text}`);
  // A member who held the folder until their account was disabled, and a workspace machine that edits every board.
  const d = person();
  await member(owner, W, d);
  await ok(owner, 'set_folder_member', [F, id(d), 'manager']);
  await ok(service, 'deactivate_workspace_identity', [id(d)]);
  const machineName = named('folder-machine');
  await ok(owner, 'create_workspace_service_account', [W, machineName, 'editor', true, []]);
  const sa = (await rows(owner, 'my_workspace_service_accounts')).find(row => row.name === machineName);
  const keyId = token();
  await ok(owner, 'create_workspace_api_key', [sa.id, keyId, randomBytes(32).toString('hex'), named('key'), 'editor', true, [], { none: [] }]);
  const machine = as(OURS, `machine:${keyId}`, { aud: 'redcrayon-db' });
  assert.ok((await where(machine, 'visible_board', 'id', B)).length > 0, 'the machine reads the board');
  for (const [label, who] of [['disabled account', d], ['workspace machine', machine]]) {
    await denied(who, 'rename_folder', [F, named(label)], /folder rule: sign in with a human account/);
    await denied(who, 'create_folder', [W, F, named(label)], /folder rule: sign in with a human account/);
    await denied(who, 'move_board_to_folder', [B, 0], /folder rule: sign in with a human account/);
    await denied(who, 'set_folder_member', [F, id(m), 'viewer'], /folder rule: sign in with a human account/);
    await denied(who, 'set_folder_tags', [F, [label]], /folder rule: sign in with a human account/);
    await denied(who, 'set_board_tags', [B, [label]], /tag rule: sign in with a human account/);
  }
  for (const [label, who] of [['member', m], ['other workspace', other], ['agent', a], ['service account', service], ['disabled account', d], ['workspace machine', machine]]) {
    assert.equal((await where(who, 'my_folders', 'id', F)).length, 0, `${label}: folder`);
    assert.equal((await where(who, 'my_folder_grants', 'folder_id', F)).length, 0, `${label}: grants`);
    assert.equal((await where(who, 'my_folder_team_grants', 'folder_id', F)).length, 0, `${label}: team grants`);
    assert.equal((await where(who, 'my_folder_tags', 'folder_id', F)).length, 0, `${label}: folder tags`);
    assert.equal((await where(who, 'my_board_tags', 'board_id', B)).length, 0, `${label}: board tags`);
    assert.equal(await folderOf(who, B), undefined, `${label}: board folder`);
  }
  assert.equal(await folderOf(owner, B), F);
});

test('my_board_folders gives a branch its base board\'s folder', async () => {
  const owner = person(), m = person(), n = person();
  const W = await workspace(owner, 'branch-folder');
  await member(owner, W, m);
  await member(owner, W, n);
  const B = await board(owner, W, 'branch-folder-base'), F = await folder(owner, W);
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_member', [F, id(m), 'viewer']);
  await ok(owner, 'create_architecture_proposal', [B, named('branch-folder'), token()]);
  const BR = (await rows(owner, 'my_boards')).find(row => row.name === named('branch-folder')).boardId;
  for (const who of [owner, m]) assert.deepEqual([await folderOf(who, B), await folderOf(who, BR)], [F, F]);
  await ok(owner, 'set_workspace_board_member', [B, id(n), 'viewer']);
  assert.ok(await permission(n, B), 'n reads the board through a board grant');
  assert.equal(await folderOf(n, B), undefined, 'a folder outside my_folders stays unnamed');
});

test('a branch does not reveal the folders above its base', async () => {
  const owner = person(), e = person(), mgr = person();
  const W = await workspace(owner, 'branch-reveal');
  await member(owner, W, e);
  await member(owner, W, mgr);
  const P = await folder(owner, W), F = await folder(owner, W, { parentId: P });
  const B = await board(owner, W, 'branch-reveal-base');
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_team', [F, await team(owner, W), 'viewer']);
  await ok(owner, 'set_folder_tags', [F, ['secret']]);
  await ok(owner, 'set_workspace_board_member', [B, id(e), 'editor']);
  await ok(owner, 'set_workspace_board_member', [B, id(mgr), 'manager']);
  await ok(e, 'create_architecture_proposal', [B, named('reveal-branch'), token()]);
  const BR = (await rows(e, 'my_boards')).find(row => row.name === named('reveal-branch')).boardId;
  assert.equal((await permission(e, BR))?.role, 'manager', 'the editor manages the branch they made');
  const chain = [P, F];
  assert.deepEqual(await myFolders(e, W), {});
  assert.equal((await rows(e, 'my_folder_grants')).some(g => chain.includes(g.folderId)), false);
  assert.equal((await rows(e, 'my_folder_team_grants')).some(g => chain.includes(g.folderId)), false);
  assert.equal((await rows(e, 'my_folder_tags')).some(g => chain.includes(g.folderId)), false);
  assert.deepEqual([await folderOf(e, B), await folderOf(e, BR)], [undefined, undefined]);
  assert.deepEqual(await myFolders(mgr, W), { [P]: '', [F]: '' }, 'the base board\'s manager still sees the chain');
  assert.deepEqual([await folderOf(mgr, B), await folderOf(mgr, BR)], [F, F]);
});

test('an incident board is filed in its source board\'s folder', async () => {
  const owner = person(), reader = person(), outsider = person();
  const W = await workspace(owner, 'incident-folder');
  await member(owner, W, reader);
  await member(owner, W, outsider);
  const F = await folder(owner, W), B = await board(owner, W, 'incident-source');
  await ok(owner, 'move_board_to_folder', [B, F]);
  await ok(owner, 'set_folder_member', [F, id(reader), 'viewer']);
  assert.equal((await permission(reader, B))?.role, 'viewer', 'the reader reaches the source only through its folder');
  await ok(owner, 'open_incident', [B, named('group'), named('Incident'), 'firing', 0]);
  const [incident] = await sql(OWNER, `SELECT * FROM incident WHERE source_board_id = ${B}`);
  assert.equal(await folderOf(owner, incident.boardId), F);
  assert.equal((await permission(reader, incident.boardId))?.role, 'viewer', 'the folder grant reaches the incident board');
  assert.equal(await permission(outsider, incident.boardId), undefined, 'a member with no folder role gets nothing');
});
