// GitHub plugin (PLUGINS.md, "## GitHub"): a main board per connected repository and a board per
// pull request, which members view and do not edit. The dashboard server, as the service, drives
// every action but connect and compare mode. All tables are private; views expose what each reader may see.
import {
  table, t, SenderError, Identity, Timestamp, bundleText, captureBoard, parseBundle, restoreBoard,
  pluginEnabled, assignBoardWorkspace, humanBoardRole, membership, roleRank, type ModuleApi,
} from '@draw/module';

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

export const DAILY_JOBS = 100;
const DAY_MICROS = 86_400_000_000n;
const HOUR_MICROS = 3_600_000_000n;
const NONCE = /^[0-9a-f]{64}$/;

const fail = (sentence: string): never => { throw new SenderError(`github rule: ${sentence}`); };
const admin = (ctx: any, workspaceId: bigint) => ['owner', 'admin'].includes(membership(ctx, workspaceId)?.role);
const OFF = 'the GitHub plugin is off in this workspace; a workspace owner or admin can turn it on';
const on = (ctx: any, workspaceId: bigint) => { if (!pluginEnabled(ctx, workspaceId, 'github')) fail(OFF); };
const day = (ctx: any) => Number(ctx.timestamp.microsSinceUnixEpoch / DAY_MICROS);

export function features(db: any, api: ModuleApi): any {
  const reducer = api.reducer;
  const manager = (ctx: any, workspaceId: bigint) => {
    if (!api.isHuman(ctx)) fail('sign in with a human account');
    if (!admin(ctx, workspaceId)) fail('only a workspace owner or admin can change the GitHub connection');
  };
  const repoOf = (ctx: any, repoId: bigint) => {
    const repo = ctx.db.githubRepo.repoId.find(repoId);
    if (!repo || repo.status === 'removed') fail('this repository is not connected');
    return repo;
  };
  const pullOf = (ctx: any, repoId: bigint, number: number) => [...ctx.db.githubPull.repoId.filter(repoId)].find((p: any) => p.number === number);

  // The repository's main board, copied into a new board members view (the bundle helpers, as Versions restores).
  function copyMain(ctx: any, repo: any, number: number) {
    const text = bundleText(captureBoard(ctx, repo.boardId, { workspaceId: repo.workspaceId, architecture: undefined }));
    const bundle = parseBundle(text, { time: m => new Timestamp(m), identity: h => Identity.fromString(h) });
    const name = `${repo.fullName} #${number}`.slice(0, 100);
    const board = api.insertBoard(ctx, name);
    api.initCallerBoard(ctx, board.id, name, 'github');
    restoreBoard(ctx, bundle, board.id, Timestamp.UNIX_EPOCH);
    assignBoardWorkspace(ctx, board.id, repo.workspaceId, ctx.sender, 'viewer');
    api.refreshStats(ctx, board.id);
    return board;
  }

  const MyGithubInstall = t.row('MyGithubInstall', { workspaceId: t.u64(), account: t.string(), status: t.string(), limited: t.bool() });
  const MyGithubRepo = t.row('MyGithubRepo', {
    repoId: t.u64(), workspaceId: t.u64(), fullName: t.string(), boardId: t.u64(), boardSlug: t.string(), status: t.string(), mode: t.string(), error: t.string(),
  });
  const serviceView = (name: string, table: any, rows: (ctx: any) => any[]) => db.view({ name, public: true }, t.array(table.rowType), (ctx: any) => {
    try { api.assertService(ctx); } catch { return []; }
    return rows(ctx);
  });

  return {
    // Connect, as the owner or admin: the nonce is the install link's state for one hour; the runner key is the server's.
    githubBeginConnect: reducer({ workspaceId: t.u64(), serviceAccountId: t.u64(), runnerKey: t.string(), nonce: t.string() }, (ctx: any, { workspaceId, serviceAccountId, runnerKey, nonce }: any) => {
      manager(ctx, workspaceId);
      on(ctx, workspaceId);
      if (!NONCE.test(nonce)) fail('the connection state must be 64 lowercase hex characters');
      const old = ctx.db.githubInstall.workspaceId.find(workspaceId);
      const row = { serviceAccountId, nonce, nonceAt: ctx.timestamp };
      if (old) {
        ctx.db.githubInstall.workspaceId.update({ ...old, ...row, status: old.status === 'active' ? 'active' : 'pending', runnerKey: runnerKey || old.runnerKey });
      } else {
        ctx.db.githubInstall.insert({ workspaceId, installationId: 0n, account: '', runnerKey, ...row, status: 'pending', jobsDay: 0, jobsCount: 0 });
      }
    }),

    githubCompleteInstall: reducer({ nonce: t.string(), installationId: t.u64(), account: t.string() }, (ctx: any, { nonce, installationId, account }: any) => {
      api.assertService(ctx);
      const row = NONCE.test(nonce) ? ctx.db.githubInstall.nonce.find(nonce) : undefined;
      if (!row || ctx.timestamp.microsSinceUnixEpoch - row.nonceAt.microsSinceUnixEpoch > HOUR_MICROS) fail('this connection link expired; press Connect again');
      on(ctx, row.workspaceId);
      if ([...ctx.db.githubInstall.installationId.filter(installationId)].some((r: any) => r.workspaceId !== row.workspaceId && r.status === 'active')) {
        fail('this installation is connected to another workspace');
      }
      // The nonce column is unique; this value is per row and can never pass NONCE.
      ctx.db.githubInstall.workspaceId.update({ ...row, installationId, account, status: 'active', nonce: `used:${row.workspaceId}` });
    }),

    githubAddRepo: reducer({ installationId: t.u64(), repoId: t.u64(), fullName: t.string(), defaultBranch: t.string() }, (ctx: any, { installationId, repoId, fullName, defaultBranch }: any) => {
      api.assertService(ctx);
      const install = [...ctx.db.githubInstall.installationId.filter(installationId)].find((r: any) => r.status === 'active');
      if (!install) fail('this installation is not connected');
      const { workspaceId } = install;
      on(ctx, workspaceId);
      const old = ctx.db.githubRepo.repoId.find(repoId);
      // Already here; one still active in another workspace (that workspace reconnected elsewhere) moves below.
      if (old && old.status !== 'removed' && old.workspaceId === workspaceId) return;
      if (old && old.workspaceId === workspaceId) {
        ctx.db.githubRepo.repoId.update({ ...old, installationId, fullName, defaultBranch, status: 'drawing', error: '' });
        return;
      }
      const name = fullName.slice(0, 100);
      const board = api.insertBoard(ctx, name);
      api.initCallerBoard(ctx, board.id, name, 'github');
      assignBoardWorkspace(ctx, board.id, workspaceId, ctx.sender, 'viewer');
      const row = {
        repoId, workspaceId, installationId, fullName, defaultBranch, boardId: board.id, boardSlug: board.slug,
        mainSha: '', pendingSha: '', mode: 'frozen', status: 'drawing', jobId: '', sentAt: Timestamp.UNIX_EPOCH, error: '',
      };
      if (old) ctx.db.githubRepo.repoId.update(row); else ctx.db.githubRepo.insert(row);
      // Moved from another workspace: its pulls drop that workspace's boards; an open one's next event copies the new main board.
      if (old) for (const pull of [...ctx.db.githubPull.repoId.filter(repoId)]) {
        ctx.db.githubPull.id.update({ ...pull, boardId: 0n, boardSlug: '', jobId: '', drawnSha: '', state: 'closed' });
      }
    }),

    githubOpenPull: reducer({ repoId: t.u64(), number: t.u32(), title: t.string(), baseSha: t.string(), headSha: t.string() }, (ctx: any, { repoId, number, title, baseSha, headSha }: any) => {
      api.assertService(ctx);
      const repo = repoOf(ctx, repoId);
      on(ctx, repo.workspaceId);
      const old = pullOf(ctx, repoId, number);
      const copy = () => { const board = copyMain(ctx, repo, number); return { boardId: board.id, boardSlug: board.slug, state: 'queued' }; };
      if (!old) {
        ctx.db.githubPull.insert({
          id: 0n, repoId, number, title, baseSha, headSha, drawnSha: '', jobId: '', sentAt: Timestamp.UNIX_EPOCH, commentId: 0n, error: '',
          ...(repo.status === 'ready' ? copy() : { boardId: 0n, boardSlug: '', state: 'waiting' }),
        });
        return;
      }
      // A repeated delivery: already drawn or already sent at this head.
      if ((old.state === 'ready' && headSha === old.drawnSha) || (old.state === 'sent' && headSha === old.headSha)) return;
      // Anything else queues the head, on its board or on a fresh copy (a pull closed while waiting, or moved with its repository).
      // Dropping jobId makes an earlier job's callback a no-op, so a callback's head is the row's.
      const next = old.boardId !== 0n ? { state: 'queued' } : repo.status === 'ready' ? copy() : { state: 'waiting' };
      ctx.db.githubPull.id.update({ ...old, title, headSha, ...next, jobId: '' });
    }),

    githubReserveJob: reducer({ kind: t.string(), repoId: t.u64(), number: t.u32(), jobId: t.string(), sha: t.string() }, (ctx: any, { kind, repoId, number, jobId, sha }: any) => {
      api.assertService(ctx);
      if (!['main', 'update', 'pull'].includes(kind)) fail("a job's kind is 'main', 'update' or 'pull'");
      const repo = repoOf(ctx, repoId);
      on(ctx, repo.workspaceId);
      const pull = kind === 'pull' ? pullOf(ctx, repoId, number) : undefined;
      if (kind === 'pull' && !pull) fail('this pull request is unknown');
      if (pull && pull.boardId === 0n) fail('this pull request has no board yet');
      const install = ctx.db.githubInstall.workspaceId.find(repo.workspaceId);
      if (!install) fail('this workspace is not connected');
      const today = day(ctx), used = install.jobsDay === today ? install.jobsCount : 0;
      if (used >= DAILY_JOBS) fail(`this workspace reached its daily limit of ${DAILY_JOBS} boards drawn`);
      ctx.db.githubInstall.workspaceId.update({ ...install, jobsDay: today, jobsCount: used + 1 });
      if (pull) ctx.db.githubPull.id.update({ ...pull, jobId, sentAt: ctx.timestamp, state: 'sent' });
      else ctx.db.githubRepo.repoId.update({ ...repo, jobId, sentAt: ctx.timestamp, pendingSha: sha });
    }),

    githubJobDone: reducer({ jobId: t.string(), status: t.string(), error: t.string() }, (ctx: any, { jobId, status, error }: any) => {
      api.assertService(ctx);
      if (status !== 'ready' && status !== 'failed') fail("a job's status is 'ready' or 'failed'");
      if (!jobId) return;
      const pull = [...ctx.db.githubPull.iter()].find((p: any) => p.jobId === jobId);
      const repo = pull ? ctx.db.githubRepo.repoId.find(pull.repoId) : [...ctx.db.githubRepo.iter()].find((r: any) => r.jobId === jobId);
      if (!repo) return; // a replaced job
      on(ctx, repo.workspaceId);
      const kept = error.slice(0, 2000);
      if (pull) ctx.db.githubPull.id.update({ ...pull, ...(status === 'ready' ? { state: 'ready', drawnSha: pull.headSha, error: '' } : { state: 'failed', error: kept }) });
      else ctx.db.githubRepo.repoId.update({ ...repo, ...(status === 'ready' ? { status: 'ready', mainSha: repo.pendingSha, error: '' } : { status: 'failed', error: kept }) });
    }),

    githubSetComment: reducer({ pullId: t.u64(), commentId: t.u64() }, (ctx: any, { pullId, commentId }: any) => {
      api.assertService(ctx);
      const pull = ctx.db.githubPull.id.find(pullId);
      if (!pull) fail('this pull request is unknown');
      on(ctx, repoOf(ctx, pull.repoId).workspaceId);
      ctx.db.githubPull.id.update({ ...pull, commentId });
    }),

    // Closing, removing and uninstalling are not gated on the switch: they only stop work. Nothing is deleted.
    githubClosePull: reducer({ repoId: t.u64(), number: t.u32() }, (ctx: any, { repoId, number }: any) => {
      api.assertService(ctx);
      const pull = pullOf(ctx, repoId, number);
      if (pull) ctx.db.githubPull.id.update({ ...pull, state: 'closed', jobId: '' });
    }),

    githubRemoveRepo: reducer({ repoId: t.u64() }, (ctx: any, { repoId }: any) => {
      api.assertService(ctx);
      const repo = ctx.db.githubRepo.repoId.find(repoId);
      if (repo) ctx.db.githubRepo.repoId.update({ ...repo, status: 'removed', jobId: '' });
    }),

    githubUninstall: reducer({ installationId: t.u64() }, (ctx: any, { installationId }: any) => {
      api.assertService(ctx);
      for (const row of [...ctx.db.githubInstall.installationId.filter(installationId)]) ctx.db.githubInstall.workspaceId.update({ ...row, status: 'removed' });
      for (const repo of [...ctx.db.githubRepo.installationId.filter(installationId)]) ctx.db.githubRepo.repoId.update({ ...repo, status: 'removed', jobId: '' });
    }),

    githubSetMode: reducer({ repoId: t.u64(), mode: t.string() }, (ctx: any, { repoId, mode }: any) => {
      const repo = ctx.db.githubRepo.repoId.find(repoId);
      if (!repo) fail('this repository is not connected');
      manager(ctx, repo.workspaceId);
      on(ctx, repo.workspaceId);
      if (mode !== 'frozen') fail('only the frozen compare mode is available');
      ctx.db.githubRepo.repoId.update({ ...repo, mode });
    }),

    githubServiceInstalls: serviceView('github_service_installs', tables.githubInstall, (ctx: any) => [...ctx.db.githubInstall.iter()]),
    githubServiceRepos: serviceView('github_service_repos', tables.githubRepo, (ctx: any) => [...ctx.db.githubRepo.iter()]),
    githubServicePulls: serviceView('github_service_pulls', tables.githubPull, (ctx: any) => [...ctx.db.githubPull.iter()]),

    // Owners and admins see their workspace's connection, never its key or nonce.
    myGithubInstalls: db.view({ name: 'my_github_installs', public: true }, t.array(MyGithubInstall), (ctx: any) => {
      if (ctx.db.workspaceAccount.identity.find(ctx.sender)?.disabled) return [];
      return [...ctx.db.workspaceMember.member.filter(ctx.sender)].filter((m: any) => admin(ctx, m.workspaceId)).flatMap((m: any) => {
        const row = ctx.db.githubInstall.workspaceId.find(m.workspaceId);
        // shortcut: views have no clock, so a count from an earlier day shows limited until the next job resets it; fine while jobs are daily.
        return row ? [{ workspaceId: row.workspaceId, account: row.account, status: row.status, limited: row.jobsCount >= DAILY_JOBS }] : [];
      });
    }),

    // Every member who can read the repository's main board (guests only through a grant), with the plugin on.
    myGithubRepos: db.view({ name: 'my_github_repos', public: true }, t.array(MyGithubRepo), (ctx: any) => {
      return [...ctx.db.workspaceMember.member.filter(ctx.sender)].flatMap((m: any) => {
        if (!pluginEnabled(ctx, m.workspaceId, 'github')) return [];
        return [...ctx.db.githubRepo.workspaceId.filter(m.workspaceId)].filter((r: any) => roleRank(humanBoardRole(ctx, r.boardId)) >= 1).map((r: any) => ({
          repoId: r.repoId, workspaceId: r.workspaceId, fullName: r.fullName, boardId: r.boardId, boardSlug: r.boardSlug, status: r.status, mode: r.mode, error: r.error,
        }));
      });
    }),
  };
}
