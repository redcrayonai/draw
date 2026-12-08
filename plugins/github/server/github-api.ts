// A small client for the code host's HTTP API. Only fetch and crypto.subtle: the dashboard server may run on a Workers-style runtime.
const HOST = 'https://api.github.com';

export class GithubError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'GithubError';
  }
}

const enc = new TextEncoder();
const b64url = (bytes: Uint8Array | string) => {
  const raw = typeof bytes === 'string' ? enc.encode(bytes) : bytes;
  return btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

// `template` names the call in errors (never the real path, which may hold ids); no message carries a token.
async function call(request: typeof fetch, method: string, template: string, path: string, token: string, body?: unknown, host = HOST): Promise<{ status: number; data: any }> {
  const response = await request(host + path, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'draw-github-plugin',
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new GithubError(response.status, `GitHub ${method} ${template} failed (${response.status}).`);
  return { status: response.status, data: await response.json().catch(() => ({})) };
}

// Checked before a name goes into an API path; a first character that is a letter or digit also rules out '.' and '..'.
const REPO = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const repoPath = (fullName: string) => {
  if (!REPO.test(fullName)) throw new GithubError(400, 'The repository name must be owner/name.');
  return fullName;
};

export async function verifySignature(secret: string, body: Uint8Array<ArrayBuffer>, header: string | null): Promise<boolean> {
  const match = /^sha256=([0-9a-f]{64})$/.exec(header ?? '');
  if (!match) return false;
  const signature = Uint8Array.from(match[1].match(/../g)!, (h) => parseInt(h, 16));
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
  return crypto.subtle.verify('HMAC', key, signature, body);
}

export async function appJwt(appId: string, pkcs8Pem: string, now = Math.floor(Date.now() / 1000)): Promise<string> {
  const notPkcs8 = new GithubError(500, 'GITHUB_APP_PRIVATE_KEY must be a PKCS#8 private key.');
  const pem = pkcs8Pem.replace(/\\n/g, '\n');
  if (!pem.includes('-----BEGIN PRIVATE KEY-----')) throw notPkcs8;
  const der = pem.replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(der), (c) => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  } catch {
    throw notPkcs8;
  }
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }))}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(unsigned));
  return `${unsigned}.${b64url(new Uint8Array(signature))}`;
}

export async function installationToken(jwt: string, installationId: bigint, scope: { repositoryId?: bigint; write?: boolean }, request: typeof fetch = fetch): Promise<string> {
  const body = {
    ...(scope.repositoryId === undefined ? {} : { repository_ids: [Number(scope.repositoryId)] }),
    permissions: scope.write ? { pull_requests: 'write' } : { contents: 'read' },
  };
  const { data } = await call(request, 'POST', '/app/installations/{id}/access_tokens', `/app/installations/${installationId}/access_tokens`, jwt, body);
  if (typeof data.token !== 'string') throw new GithubError(502, 'GitHub POST /app/installations/{id}/access_tokens returned no token.');
  return data.token;
}

export async function userSeesInstallation(clientId: string, clientSecret: string, code: string, installationId: bigint, request: typeof fetch = fetch): Promise<boolean> {
  const exchange = await request('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'draw-github-plugin' },
    body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code }),
    signal: AbortSignal.timeout(15_000),
  });
  const granted = exchange.ok ? await exchange.json().catch(() => ({})) : {};
  if (typeof granted.access_token !== 'string') return false;
  const { data } = await call(request, 'GET', '/user/installations', '/user/installations?per_page=100', granted.access_token);
  return Array.isArray(data.installations) && data.installations.some((i: { id: number | string }) => BigInt(i.id) === installationId);
}

export async function installationRepos(token: string, request: typeof fetch = fetch): Promise<{ id: bigint; fullName: string; defaultBranch: string; account: string }[]> {
  const out: { id: bigint; fullName: string; defaultBranch: string; account: string }[] = [];
  for (let page = 1; page <= 3; page++) {
    const { data } = await call(request, 'GET', '/installation/repositories', `/installation/repositories?per_page=100&page=${page}`, token);
    const list: any[] = Array.isArray(data.repositories) ? data.repositories : [];
    for (const r of list) out.push({ id: BigInt(r.id), fullName: String(r.full_name), defaultBranch: String(r.default_branch), account: String(r.owner?.login) });
    if (list.length < 100) break;
  }
  return out;
}

export async function upsertComment(token: string, fullName: string, pull: number, commentId: bigint, body: string, request: typeof fetch = fetch): Promise<bigint> {
  if (commentId !== 0n) {
    try {
      const { data } = await call(request, 'PATCH', '/repos/{repo}/issues/comments/{id}', `/repos/${repoPath(fullName)}/issues/comments/${commentId}`, token, { body });
      return BigInt(data.id);
    } catch (e) {
      if (!(e instanceof GithubError) || e.status !== 404) throw e; // the comment was deleted: post a new one
    }
  }
  const { data } = await call(request, 'POST', '/repos/{repo}/issues/{pull}/comments', `/repos/${repoPath(fullName)}/issues/${pull}/comments`, token, { body });
  return BigInt(data.id);
}

const COMMIT = /^[0-9a-f]{40}$/;

/** The commit a pull request branched from: the base of a three-dot compare. */
export async function mergeBase(token: string, fullName: string, base: string, head: string, request: typeof fetch = fetch): Promise<string> {
  if (!COMMIT.test(base) || !COMMIT.test(head)) throw new GithubError(400, 'Both commits must be 40 hex characters.');
  const { data } = await call(request, 'GET', '/repos/{repo}/compare/{base}...{head}', `/repos/${repoPath(fullName)}/compare/${base}...${head}`, token);
  const sha = data.merge_base_commit?.sha;
  if (typeof sha !== 'string' || !COMMIT.test(sha)) throw new GithubError(502, 'GitHub GET /repos/{repo}/compare/{base}...{head} returned no merge base.');
  return sha;
}

export async function headOf(token: string, fullName: string, ref: string, request: typeof fetch = fetch): Promise<string> {
  const { data } = await call(request, 'GET', '/repos/{repo}/commits/{ref}', `/repos/${repoPath(fullName)}/commits/${encodeURIComponent(ref)}`, token);
  if (typeof data.sha !== 'string' || !/^[0-9a-f]{40}$/.test(data.sha)) throw new GithubError(502, 'GitHub GET /repos/{repo}/commits/{ref} returned no commit sha.');
  return data.sha;
}
