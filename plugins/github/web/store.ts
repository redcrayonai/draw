import { writable, type DbConnection, type MyGithubInstall, type MyGithubRepo } from '@draw/client';

export const githubInstalls = writable<MyGithubInstall[]>([]);
export const githubRepos = writable<MyGithubRepo[]>([]);

export function reset(): void {
  githubInstalls.set([]);
  githubRepos.set([]);
}

/** Its own subscription: an older server without these views still serves boards. */
export function attach(conn: DbConnection, stale: () => boolean): void {
  if (!('myGithubInstalls' in conn.db) || !('myGithubRepos' in conn.db)) return;
  const rebuild = () => {
    if (stale()) return;
    githubInstalls.set([...conn.db.myGithubInstalls.iter()]);
    githubRepos.set([...conn.db.myGithubRepos.iter()].sort((a, b) => a.fullName.localeCompare(b.fullName)));
  };
  for (const t of [conn.db.myGithubInstalls, conn.db.myGithubRepos]) {
    t.onInsert(rebuild);
    t.onUpdate(rebuild);
    t.onDelete(rebuild);
  }
  conn.subscriptionBuilder().onApplied(rebuild).onError(() => { if (!stale()) reset(); })
    .subscribe(['SELECT * FROM my_github_installs', 'SELECT * FROM my_github_repos']);
}
