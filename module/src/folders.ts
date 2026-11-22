import { table, t, SenderError } from 'spacetimedb/server';
import { boardRole, strongestRole } from './workspace-policy';
import { folderChain, chainInputs, folderName, type RoleInputs } from './folder-policy';
import { LIMITS } from './limits';
import { isWorkspaceMachine } from './workspace-service-accounts';
// workspaces.ts imports this file too: use `membership` inside function bodies only.
import { membership } from './workspaces';

export const folderTables = {
  folder: table({}, { id: t.u64().primaryKey().autoInc(), workspaceId: t.u64().index('btree'), parentId: t.u64().index('btree'), name: t.string(), defaultRole: t.string(), createdBy: t.identity(), createdAt: t.timestamp() }),
  boardFolder: table({}, { boardId: t.u64().primaryKey(), folderId: t.u64().index('btree') }),
  historyFolder: table({}, { historyId: t.u64().primaryKey(), folderId: t.u64().index('btree') }),
  folderGrant: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), member: t.identity().index('btree'), role: t.string() }),
  folderTeamGrant: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), teamId: t.u64().index('btree'), role: t.string() }),
  boardTag: table({}, { id: t.u64().primaryKey().autoInc(), boardId: t.u64().index('btree'), tag: t.string() }),
  folderTag: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), tag: t.string() }),
};

/** 0n at the root. A branch sits where its base sits; a snapshot where its history sits. */
export function folderOfBoard(ctx: any, boardId: bigint): bigint {
  let version = ctx.db.architectureVersion.boardId.find(boardId);
  if (version?.assertionMode === 'intent') {
    // A branch's base is never a branch, so one hop reaches it; stored data that says otherwise gets the root.
    boardId = version.baseBoardId;
    version = ctx.db.architectureVersion.boardId.find(boardId);
    if (version?.assertionMode === 'intent') return 0n;
  }
  if (version?.assertionMode === 'fact' && version.historyId !== 0n) return ctx.db.historyFolder.historyId.find(version.historyId)?.folderId ?? 0n;
  return ctx.db.boardFolder.boardId.find(boardId)?.folderId ?? 0n;
}

/** The folder chain's grants for `identity`; team grants count only for a full member, as on boards. */
export function folderInputs(ctx: any, folderId: bigint, workspaceId: bigint, identity: any, member: any): RoleInputs {
  const chain = folderChain((id: bigint) => ctx.db.folder.id.find(id), folderId, workspaceId);
  const teams = new Set<bigint>();
  if (member?.role === 'member') for (const m of ctx.db.workspaceTeamMember.member.filter(identity)) if (ctx.db.workspaceTeam.id.find(m.teamId)?.workspaceId === workspaceId) teams.add(m.teamId);
  return chainInputs(chain, (id: bigint) => ({
    direct: strongestRole(...[...ctx.db.folderGrant.folderId.filter(id)].filter((g: any) => g.member.isEqual(identity)).map((g: any) => g.role)),
    team: strongestRole(...[...ctx.db.folderTeamGrant.folderId.filter(id)].filter((g: any) => teams.has(g.teamId)).map((g: any) => g.role)),
  }));
}

export function boardFolderInputs(ctx: any, boardId: bigint, workspaceId: bigint, identity: any, member: any): RoleInputs {
  return folderInputs(ctx, folderOfBoard(ctx, boardId), workspaceId, identity, member);
}

export function folderRole(ctx: any, folderId: bigint, identity = ctx.sender): string {
  if (isWorkspaceMachine(ctx, identity)) return '';
  if (ctx.db.workspaceAccount.identity.find(identity)?.disabled !== false) return '';
  if (ctx.db.agentLink.agent.find(identity) || ctx.db.serviceAccount.identity.find(identity)) return '';
  const folder = ctx.db.folder.id.find(folderId);
  if (!folder) return '';
  const member = membership(ctx, folder.workspaceId, identity);
  const inputs = folderInputs(ctx, folderId, folder.workspaceId, identity, member);
  return boardRole(member?.role ?? '', inputs.workspace, inputs.team, inputs.direct);
}

export function folderFeatures(_db: any, hooks: any): any {
  const reducer = hooks.reducer;
  const human = (ctx: any) => {
    if (!hooks.isHuman(ctx)) throw new SenderError('folder rule: sign in with a human account');
    // Existing sockets survive module upgrades without rerunning onConnect.
    if (!ctx.db.workspaceAccount.identity.find(ctx.sender)) ctx.db.workspaceAccount.insert({ identity: ctx.sender, disabled: false });
  };
  const find = (ctx: any) => (id: bigint) => ctx.db.folder.id.find(id);
  return {
    createFolder: reducer({ workspaceId: t.u64(), parentId: t.u64(), name: t.string() }, (ctx: any, args: any) => {
      human(ctx);
      const member = membership(ctx, args.workspaceId);
      if (!ctx.db.workspace.id.find(args.workspaceId) || !member) throw new SenderError('folder rule: workspace is unavailable');
      if (member.role === 'guest') throw new SenderError('folder rule: guests cannot create folders');
      if (args.parentId !== 0n) {
        const parent = ctx.db.folder.id.find(args.parentId);
        if (!parent || parent.workspaceId !== args.workspaceId) throw new SenderError('folder rule: parent folder is unavailable');
        if (!['editor', 'manager'].includes(folderRole(ctx, parent.id))) throw new SenderError('folder rule: only a folder editor can add folders inside it');
        if (folderChain(find(ctx), parent.id, args.workspaceId).length >= LIMITS.folderDepth) throw new SenderError(`folder rule: folders nest at most ${LIMITS.folderDepth} levels deep`);
      }
      let name: string;
      try { name = folderName(args.name); } catch (e) { throw new SenderError((e as Error).message); }
      const folder = ctx.db.folder.insert({ id: 0n, workspaceId: args.workspaceId, parentId: args.parentId, name, defaultRole: 'none', createdBy: ctx.sender, createdAt: ctx.timestamp });
      ctx.db.folderGrant.insert({ id: 0n, folderId: folder.id, member: ctx.sender, role: 'manager' });
    }),
  };
}
