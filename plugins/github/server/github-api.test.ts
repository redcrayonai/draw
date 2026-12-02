// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { createHmac, generateKeyPairSync, verify } from 'node:crypto';
import { GithubError, appJwt, headOf, installationRepos, mergeBase, installationToken, upsertComment, userSeesInstallation, verifySignature } from './github-api';

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };
const fake = (answer: (c: Call) => Response) => {
  const calls: Call[] = [];
  const request = (async (input: string | URL, init: RequestInit = {}) => {
    const call = { url: String(input), method: init.method ?? 'GET', body: init.body ? JSON.parse(String(init.body)) : undefined, headers: init.headers as Record<string, string> };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { calls, request };
};
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const TOKEN = 'ghs_secretTOKEN123';

describe('verifySignature', () => {
  const body = new TextEncoder().encode('{"a":1}');
  const header = 'sha256=' + createHmac('sha256', 's3').update(body).digest('hex');
  it('accepts a good signature', async () => expect(await verifySignature('s3', body, header)).toBe(true));
  it('rejects a flipped byte, sha1, null and garbage', async () => {
    const bad = body.slice();
    bad[0] ^= 1;
    expect(await verifySignature('s3', bad, header)).toBe(false);
    expect(await verifySignature('s3', body, header.replace('sha256', 'sha1'))).toBe(false);
    expect(await verifySignature('s3', body, null)).toBe(false);
    expect(await verifySignature('s3', body, 'sha256=zz')).toBe(false);
  });
});

describe('appJwt', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  it('signs RS256 with iat now-60 and exp now+540', async () => {
    const jwt = await appJwt('123', pem, 1000);
    const [h, p, s] = jwt.split('.');
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(claims).toEqual({ iat: 940, exp: 1540, iss: '123' });
    expect(claims.exp - claims.iat).toBe(600);
    expect(verify('RSA-SHA256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s, 'base64url'))).toBe(true);
  });
  it('accepts literal \\n sequences', async () => {
    expect(await appJwt('1', pem.trim().replace(/\n/g, '\\n'), 1000)).toContain('.');
  });
  it('refuses a non PKCS#8 key without echoing it', async () => {
    const pkcs1 = privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
    await expect(appJwt('1', pkcs1)).rejects.toMatchObject({ status: 500, message: 'GITHUB_APP_PRIVATE_KEY must be a PKCS#8 private key.' });
  });
});

describe('installationToken', () => {
  it('asks for a read-only clone token', async () => {
    const { calls, request } = fake(() => json({ token: 'tok' }, 201));
    expect(await installationToken('jwt', 7n, { repositoryId: 42n }, request)).toBe('tok');
    expect(calls[0].url).toBe('https://api.github.com/app/installations/7/access_tokens');
    expect(calls[0].method).toBe('POST');
    expect(calls[0].body).toEqual({ repository_ids: [42], permissions: { contents: 'read' } });
    expect(calls[0].headers['x-github-api-version']).toBe('2022-11-28');
    expect(calls[0].headers['user-agent']).toBe('draw-github-plugin');
  });
  it('asks for a comment token', async () => {
    const { calls, request } = fake(() => json({ token: 'tok' }, 201));
    await installationToken('jwt', 7n, { repositoryId: 42n, write: true }, request);
    expect(calls[0].body).toEqual({ repository_ids: [42], permissions: { pull_requests: 'write' } });
  });
  it('throws GithubError on 404 without the jwt', async () => {
    const { request } = fake(() => json({ message: 'Not Found' }, 404));
    const error = await installationToken('jwt-secret', 7n, {}, request).catch((e) => e);
    expect(error).toBeInstanceOf(GithubError);
    expect(error.status).toBe(404);
    expect(error.message).not.toContain('jwt-secret');
  });
});

describe('userSeesInstallation', () => {
  const run = (list: unknown, exchange: unknown = { access_token: 'utok' }) => {
    const { calls, request } = fake((c) => (c.url.startsWith('https://github.com/') ? json(exchange) : json(list)));
    return { calls, result: userSeesInstallation('cid', 'csecret', 'code1', 5n, request) };
  };
  it('true when the list holds the id', async () => {
    const { result, calls } = run({ installations: [{ id: 4 }, { id: 5 }] });
    expect(await result).toBe(true);
    expect(calls[0].headers.accept).toBe('application/json');
    expect(calls[1].url).toBe('https://api.github.com/user/installations?per_page=100');
  });
  it('false when it does not', async () => expect(await run({ installations: [{ id: 4 }] }).result).toBe(false));
  it('false when the exchange returns an error', async () => {
    const { result, calls } = run({ installations: [{ id: 5 }] }, { error: 'bad_verification_code' });
    expect(await result).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe('installationRepos', () => {
  it('pages and maps repositories', async () => {
    const repo = (id: number) => ({ id, full_name: `o/r${id}`, default_branch: 'main', owner: { login: 'o' } });
    const { calls, request } = fake((c) => json({ repositories: c.url.includes('&page=1') ? Array.from({ length: 100 }, (_, i) => repo(i)) : [repo(9007199254740993 as number)] }));
    const repos = await installationRepos(TOKEN, request);
    expect(repos).toHaveLength(101);
    expect(repos[0]).toEqual({ id: 0n, fullName: 'o/r0', defaultBranch: 'main', account: 'o' });
    expect(calls).toHaveLength(2);
  });
  it('stops at 300', async () => {
    const { request } = fake(() => json({ repositories: Array.from({ length: 100 }, (_, i) => ({ id: i, full_name: 'o/r', default_branch: 'main', owner: { login: 'o' } })) }));
    expect(await installationRepos(TOKEN, request)).toHaveLength(300);
  });
});

describe('upsertComment', () => {
  it('POSTs when there is no comment', async () => {
    const { calls, request } = fake(() => json({ id: 11 }, 201));
    expect(await upsertComment(TOKEN, 'o/r', 3, 0n, 'hi', request)).toBe(11n);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://api.github.com/repos/o/r/issues/3/comments']);
    expect(calls[0].body).toEqual({ body: 'hi' });
  });
  it('PATCHes an existing comment', async () => {
    const { calls, request } = fake(() => json({ id: 11 }));
    expect(await upsertComment(TOKEN, 'o/r', 3, 11n, 'hi', request)).toBe(11n);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['PATCH https://api.github.com/repos/o/r/issues/comments/11']);
  });
  it('POSTs again after a PATCH 404', async () => {
    const { calls, request } = fake((c) => (c.method === 'PATCH' ? json({}, 404) : json({ id: 12 }, 201)));
    expect(await upsertComment(TOKEN, 'o/r', 3, 11n, 'hi', request)).toBe(12n);
    expect(calls.map((c) => c.method)).toEqual(['PATCH', 'POST']);
  });
  it('never puts the token in an error', async () => {
    const { request } = fake(() => json({ message: `bad ${TOKEN}` }, 403));
    const error = await upsertComment(TOKEN, 'o/r', 3, 0n, 'hi', request).catch((e) => e);
    expect(error).toBeInstanceOf(GithubError);
    expect(error.status).toBe(403);
    expect(error.message).not.toContain(TOKEN);
  });
});

describe('headOf', () => {
  const SHA = 'a'.repeat(40);
  it('returns the commit sha', async () => {
    const { calls, request } = fake(() => json({ sha: SHA }));
    expect(await headOf(TOKEN, 'o/r', 'main', request)).toBe(SHA);
    expect(calls[0].url).toBe('https://api.github.com/repos/o/r/commits/main');
  });
  it('throws on anything else', async () => {
    const { request } = fake(() => json({ sha: 'nope' }));
    await expect(headOf(TOKEN, 'o/r', 'main', request)).rejects.toBeInstanceOf(GithubError);
  });
});

describe('mergeBase', () => {
  const A = 'a'.repeat(40), B = 'b'.repeat(40), M = 'c'.repeat(40);
  it('returns the merge base of a three-dot compare', async () => {
    const { calls, request } = fake(() => json({ merge_base_commit: { sha: M } }));
    expect(await mergeBase(TOKEN, 'o/r', A, B, request)).toBe(M);
    expect(calls[0].url).toBe(`https://api.github.com/repos/o/r/compare/${A}...${B}`);
    expect(calls[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });
  it('throws on a missing merge base, and refuses a commit that is not 40 hex before any request', async () => {
    await expect(mergeBase(TOKEN, 'o/r', A, B, fake(() => json({ merge_base_commit: { sha: 'nope' } })).request)).rejects.toBeInstanceOf(GithubError);
    const { calls, request } = fake(() => json({ merge_base_commit: { sha: M } }));
    for (const [base, head] of [['main', B], [A, 'a'.repeat(39)], [A, `${B}/x`], [A.toUpperCase(), B]]) {
      await expect(mergeBase(TOKEN, 'o/r', base, head, request)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toEqual([]);
  });
});

describe('repository names', () => {
  it('refuses a name that is not owner/name before any request', async () => {
    const { calls, request } = fake(() => json({ id: 1, sha: 'a'.repeat(40) }));
    for (const name of ['../x', 'o/..', 'o/r/issues', 'o', '-o/r', 'o/r?x=1', 'o /r', '']) {
      await expect(headOf(TOKEN, name, 'main', request)).rejects.toMatchObject({ status: 400 });
      await expect(upsertComment(TOKEN, name, 3, 0n, 'hi', request)).rejects.toMatchObject({ status: 400 });
    }
    expect(calls).toEqual([]);
    expect(await headOf(TOKEN, 'o-1/r.e_po', 'main', request)).toBe('a'.repeat(40));
  });
});
