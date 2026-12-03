import { beforeEach, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import type { DbConnection } from '@draw/client';
// The client pulls in every plugin's web part, which pull the client back in; this test needs none of them.
vi.mock('$lib/plugin-mounts', () => ({ attachPluginParts: () => {}, resetPluginParts: () => {} }));
import { attach, githubInstalls, githubRepos, reset } from './store';

const install = { workspaceId: 4n, account: 'acme', status: 'active', limited: false };
const repo = (repoId: bigint, fullName: string) => ({ repoId, workspaceId: 4n, fullName, boardId: 1n, boardSlug: 's', status: 'ready', mode: 'frozen', error: '' });
function connection() {
  const mk = (rows: unknown[]) => ({ iter: () => rows.values(), onInsert: vi.fn(), onUpdate: vi.fn(), onDelete: vi.fn() });
  const installs = mk([install]);
  const repos = mk([repo(2n, 'acme/b'), repo(1n, 'acme/a')]);
  const subscription = { onApplied: vi.fn(), onError: vi.fn(), subscribe: vi.fn() };
  subscription.onApplied.mockReturnValue(subscription);
  subscription.onError.mockReturnValue(subscription);
  const c = { db: { myGithubInstalls: installs, myGithubRepos: repos }, subscriptionBuilder: () => subscription } as unknown as DbConnection;
  return { c, installs, repos, subscription };
}
beforeEach(reset);

it('subscribes to both views and fills the stores on applied and row changes', () => {
  const { c, installs, repos, subscription } = connection();
  attach(c, () => false);
  expect(subscription.subscribe).toHaveBeenCalledWith(['SELECT * FROM my_github_installs', 'SELECT * FROM my_github_repos']);
  subscription.onApplied.mock.calls[0][0]();
  expect(get(githubInstalls)).toEqual([install]);
  expect(get(githubRepos).map((r) => r.fullName)).toEqual(['acme/a', 'acme/b']);
  githubInstalls.set([]);
  repos.onUpdate.mock.calls[0][0]();
  installs.onDelete.mock.calls[0][0]();
  expect(get(githubInstalls)).toEqual([install]);
});

it('ignores stale callbacks and clears on subscription failure and reset', () => {
  const { c, subscription } = connection();
  let stale = true;
  attach(c, () => stale);
  subscription.onApplied.mock.calls[0][0]();
  subscription.onError.mock.calls[0][0]();
  expect(get(githubInstalls)).toEqual([]);
  stale = false;
  subscription.onApplied.mock.calls[0][0]();
  subscription.onError.mock.calls[0][0]();
  expect(get(githubInstalls)).toEqual([]);
  expect(get(githubRepos)).toEqual([]);
});

it('leaves older servers without the views usable', () => {
  const c = { db: {}, subscriptionBuilder: vi.fn() };
  expect(() => attach(c as unknown as DbConnection, () => false)).not.toThrow();
  expect(c.subscriptionBuilder).not.toHaveBeenCalled();
});
