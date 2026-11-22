// Real database folder access: a board inherits the grants of its folder and the folders above it.
// Run alone after verify-workspaces-local.mjs: it serves the same saved ES256 issuer on STDB_TEST_ISSUER_PORT.
// Folders come from create_folder; placements, grants and folder defaults are seeded with owner SQL until their reducers exist.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, randomUUID, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { identityFromClaims } from '../shared/identity.ts';

const { STDB_URL: BASE, STDB_DB: DB, STDB_OWNER_TOKEN: OWNER, MCP_ORIGIN, BROWSER_ISSUER, APP_ORIGINS, STDB_TEST_ISSUER_KEY: KEY_FILE } = process.env;
if (!BASE || !DB || !OWNER || DB === 'redcrayon' || !MCP_ORIGIN || !BROWSER_ISSUER || !APP_ORIGINS || !KEY_FILE) {
  throw new Error('run through scripts/stdb-test.sh with an isolated database and test issuers');
}
const APP = APP_ORIGINS.split(',')[0];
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
  const name = named('team');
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

test('a sixth nested level is refused', async () => {
  const owner = person();
  const W = await workspace(owner, 'folder-depth');
  let parentId = 0;
  for (let level = 1; level <= 5; level++) parentId = await folder(owner, W, { parentId });
  await denied(owner, 'create_folder', [W, parentId, named('too-deep')], /folder rule/);
});
