import { apiToken, appHref } from '@draw/client';

async function post(path: string, body: unknown): Promise<Record<string, string>> {
  const token = await apiToken();
  if (!token) throw new Error('Not connected yet; wait a moment and retry.');
  const r = await fetch(appHref(path), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const out = await r.json().catch(() => ({ error: `The dashboard server answered ${r.status}.` }));
  if (!r.ok) throw new Error(out.error ?? `The dashboard server answered ${r.status}.`);
  return out;
}

export async function connect(workspaceId: bigint): Promise<string> {
  return (await post('/api/plugins/github/connect', { workspaceId: workspaceId.toString() })).installUrl;
}

export const retry = (repoId: bigint) => post('/api/plugins/github/retry', { repoId: repoId.toString() });
