// GitHub plugin: a main board per connected repository and a board per pull request.
// This part owns the tables; rules come in later tasks. All tables are private.
import { table, t } from '@draw/module';

export const tables = {
  // One row per workspace. installationId is 0 until the app is installed; nonce is the connect step's one-hour state.
  githubInstall: table({}, {
    workspaceId: t.u64().primaryKey(),
    installationId: t.u64().index('btree'),
    account: t.string(),
    runnerKey: t.string(),
    serviceAccountId: t.u64(),
    nonce: t.string().unique(),
    nonceAt: t.timestamp(),
    status: t.string(), // 'pending' | 'active' | 'removed'
    jobsDay: t.u32(), // days since epoch, UTC
    jobsCount: t.u32(),
  }),
  githubRepo: table({}, {
    repoId: t.u64().primaryKey(),
    workspaceId: t.u64().index('btree'),
    installationId: t.u64().index('btree'),
    fullName: t.string(),
    defaultBranch: t.string(),
    boardId: t.u64().index('btree'),
    boardSlug: t.string(),
    mainSha: t.string(), // '' until drawn
    pendingSha: t.string(),
    mode: t.string(), // 'frozen'
    status: t.string(), // 'drawing' | 'ready' | 'failed' | 'removed'
    jobId: t.string(),
    sentAt: t.timestamp(),
    error: t.string(),
  }),
  githubPull: table({}, {
    id: t.u64().primaryKey().autoInc(),
    repoId: t.u64().index('btree'),
    number: t.u32(),
    title: t.string(),
    boardId: t.u64().index('btree'), // 0 while waiting
    boardSlug: t.string(),
    baseSha: t.string(),
    headSha: t.string(),
    drawnSha: t.string(),
    state: t.string(), // 'waiting' | 'queued' | 'sent' | 'ready' | 'failed' | 'closed'
    jobId: t.string(),
    sentAt: t.timestamp(),
    commentId: t.u64(),
    error: t.string(),
  }),
};

export function features(): any { return {}; }
