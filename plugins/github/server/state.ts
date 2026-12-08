// Reads over the module's service views (plugins/github/module/index.ts). Rows come back snake_case
// with u64s as numbers (bigints above 2^53) and timestamps as microsecond cells; here they become camelCase with bigint ids.
import { env, sqlAs } from '@draw/server';

export type Install = { workspaceId: bigint; installationId: bigint; account: string; runnerKey: string; serviceAccountId: bigint; nonce: string; status: string };
export type Repo = {
  repoId: bigint; workspaceId: bigint; installationId: bigint; fullName: string; defaultBranch: string; boardId: bigint; boardSlug: string;
  mainSha: string; pendingSha: string; mode: string; status: string; jobId: string; sentAt: bigint; error: string;
};
export type Pull = {
  id: bigint; repoId: bigint; number: number; title: string; boardId: bigint; boardSlug: string; baseSha: string; headSha: string;
  drawnSha: string; state: string; jobId: string; sentAt: bigint; commentId: bigint; error: string;
};

const IDS = new Set(['id', 'workspace_id', 'installation_id', 'service_account_id', 'repo_id', 'board_id', 'comment_id']);
const micros = (cell: any) => BigInt(Array.isArray(cell) ? cell[0] : cell?.__timestamp_micros_since_unix_epoch__ ?? cell);
const camel = (row: Record<string, unknown>): any => Object.fromEntries(Object.entries(row).map(([k, v]) => [
  k.replace(/_(.)/g, (_, c: string) => c.toUpperCase()),
  IDS.has(k) ? BigInt(v as number) : k.endsWith('_at') ? micros(v) : v,
]));
// Callers pass only bigints, numbers or checked strings into `where`.
const read = async (view: string, where: string) => (await sqlAs(env.SPACETIMEDB_SERVICE_TOKEN!, `SELECT * FROM ${view} WHERE ${where}`)).map(camel);

/** The installation's active row, else any row it has. */
export async function installOf(installationId: bigint): Promise<Install | undefined> {
  const rows: Install[] = await read('github_service_installs', `installation_id = ${installationId}`);
  return rows.find((r) => r.status === 'active') ?? rows[0];
}
export const installIn = async (workspaceId: bigint): Promise<Install | undefined> => (await read('github_service_installs', `workspace_id = ${workspaceId}`))[0];
export const NONCE = /^[0-9a-f]{64}$/;
export const installByNonce = async (nonce: string): Promise<Install | undefined> =>
  NONCE.test(nonce) ? (await read('github_service_installs', `nonce = '${nonce}'`))[0] : undefined;

export const repoOf = async (repoId: bigint): Promise<Repo | undefined> => (await read('github_service_repos', `repo_id = ${repoId}`))[0];
export async function pullOf(repoId: bigint, number: number): Promise<Pull | undefined> {
  return ((await read('github_service_pulls', `repo_id = ${repoId}`)) as Pull[]).find((p) => p.number === number);
}
export async function waitingPulls(repoId: bigint): Promise<Pull[]> {
  return ((await read('github_service_pulls', `repo_id = ${repoId}`)) as Pull[]).filter((p) => p.state === 'waiting');
}

export const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The row a job was sent for: a pull request and its repository, or a repository alone. */
export async function jobOf(jobId: string): Promise<{ repo: Repo; pull?: Pull } | undefined> {
  if (!JOB_ID.test(jobId)) return undefined;
  const [pull]: Pull[] = await read('github_service_pulls', `job_id = '${jobId}'`);
  const repo: Repo | undefined = pull ? await repoOf(pull.repoId) : (await read('github_service_repos', `job_id = '${jobId}'`))[0];
  return repo && { repo, pull };
}
