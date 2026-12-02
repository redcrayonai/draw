import { table, t, SenderError } from 'spacetimedb/server';
import { boardRole, roleRank, strongestRole } from './workspace-policy';
import { folderChain, chainInputs, folderName, tagList, wouldCycle, subtreeDepth, type RoleInputs } from './folder-policy';
import { LIMITS } from './limits';
import { isWorkspaceMachine } from './workspace-service-accounts';
// workspaces.ts imports this file too: use these inside function bodies only.
import { membership, humanBoardRole, requireHuman } from './workspaces';

export const folderTables = {
  folder: table({}, { id: t.u64().primaryKey().autoInc(), workspaceId: t.u64().index('btree'), parentId: t.u64().index('btree'), name: t.string(), defaultRole: t.string(), createdBy: t.identity(), createdAt: t.timestamp() }),
  boardFolder: table({}, { boardId: t.u64().primaryKey(), folderId: t.u64().index('btree') }),
  historyFolder: table({}, { historyId: t.u64().primaryKey(), folderId: t.u64().index('btree') }),
  folderGrant: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), member: t.identity().index('btree'), role: t.string() }),
  folderTeamGrant: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), teamId: t.u64().index('btree'), role: t.string() }),
  boardTag: table({}, { id: t.u64().primaryKey().autoInc(), boardId: t.u64().index('btree'), tag: t.string() }),
  folderTag: table({}, { id: t.u64().primaryKey().autoInc(), folderId: t.u64().index('btree'), tag: t.string() }),
};

const isBranch = (version: any): boolean => version?.assertionMode === 'intent' && version.baseBoardId !== 0n;

/** 0n at the root. A branch sits where its base sits; a snapshot where its history sits. */
export function folderOfBoard(ctx: any, boardId: bigint): bigint {
  let version = ctx.db.architectureVersion.boardId.find(boardId);
  if (isBranch(version)) {
    // A branch's base is never a branch, so one hop reaches it; stored data that says otherwise gets the root.
    boardId = version.baseBoardId;
    version = ctx.db.architectureVersion.boardId.find(boardId);
    if (isBranch(version)) return 0n;
  }
  if (version?.assertionMode === 'fact' && version.historyId !== 0n) return ctx.db.historyFolder.historyId.find(version.historyId)?.folderId ?? 0n;
  return ctx.db.boardFolder.boardId.find(boardId)?.folderId ?? 0n;
}

/** The folder chain's grants for `identity`; team grants count only for a full member, as on boards. */
export function folderInputs(ctx: any, folderId: bigint, workspaceId: bigint, identity: any, member: any): RoleInputs {
  if (folderId === 0n) return { workspace: '', team: '', direct: '' };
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

// Folder roles belong to people: not workspace machines, agents, service accounts or disabled accounts.
const isPerson = (ctx: any, identity: any): boolean => !isWorkspaceMachine(ctx, identity)
  && ctx.db.workspaceAccount.identity.find(identity)?.disabled === false
  && !ctx.db.agentLink.agent.find(identity) && !ctx.db.serviceAccount.identity.find(identity);

export function folderRole(ctx: any, folderId: bigint, identity = ctx.sender): string {
  if (!isPerson(ctx, identity)) return '';
  const folder = ctx.db.folder.id.find(folderId);
  if (!folder) return '';
  const member = membership(ctx, folder.workspaceId, identity);
  const inputs = folderInputs(ctx, folderId, folder.workspaceId, identity, member);
  return boardRole(member?.role ?? '', inputs.workspace, inputs.team, inputs.direct);
}

/** A board's placement and tags; they name folders and tags of the board's workspace. */
export function dropBoardPlacement(ctx: any, boardId: bigint): void {
  ctx.db.boardFolder.boardId.delete(boardId);
  for (const row of [...ctx.db.boardTag.boardId.filter(boardId)]) ctx.db.boardTag.id.delete(row.id);
}

export function dropHistoryPlacement(ctx: any, historyId: bigint): void {
  ctx.db.historyFolder.historyId.delete(historyId);
}

export function dropMemberFolderGrants(ctx: any, workspaceId: bigint, identity: any): void {
  for (const g of [...ctx.db.folderGrant.member.filter(identity)]) if (ctx.db.folder.id.find(g.folderId)?.workspaceId === workspaceId) ctx.db.folderGrant.id.delete(g.id);
}

export function dropTeamFolderGrants(ctx: any, teamId: bigint): void {
  for (const g of [...ctx.db.folderTeamGrant.teamId.filter(teamId)]) ctx.db.folderTeamGrant.id.delete(g.id);
}

/** folderRole for every folder of the sender's workspaces in one pass; with `managed`, plus the folders above a board they manage (role ''). */
function myFolders(ctx: any, managed = true): Map<bigint, { folder: any; role: string }> {
  const out = new Map<bigint, { folder: any; role: string }>();
  if (!isPerson(ctx, ctx.sender)) return out;
  const direct = new Map<bigint, string>();
  for (const g of ctx.db.folderGrant.member.filter(ctx.sender)) direct.set(g.folderId, strongestRole(direct.get(g.folderId) ?? '', g.role));
  for (const m of ctx.db.workspaceMember.member.filter(ctx.sender)) {
    const folders = new Map<bigint, any>([...ctx.db.folder.workspaceId.filter(m.workspaceId)].map((f: any) => [f.id, f]));
    const find = (id: bigint) => folders.get(id);
    const team = new Map<bigint, string>();
    const teamIds: bigint[] = [];
    if (m.role === 'member') for (const tm of ctx.db.workspaceTeamMember.member.filter(ctx.sender)) {
      if (ctx.db.workspaceTeam.id.find(tm.teamId)?.workspaceId !== m.workspaceId) continue;
      teamIds.push(tm.teamId);
      for (const g of ctx.db.folderTeamGrant.teamId.filter(tm.teamId)) team.set(g.folderId, strongestRole(team.get(g.folderId) ?? '', g.role));
    }
    for (const folder of folders.values()) {
      const inputs = chainInputs(folderChain(find, folder.id, m.workspaceId), (id: bigint) => ({ direct: direct.get(id) ?? '', team: team.get(id) ?? '' }));
      const role = boardRole(m.role, inputs.workspace, inputs.team, inputs.direct);
      if (role) out.set(folder.id, { folder, role });
    }
    // An owner or admin already holds every folder.
    if (!managed || m.role === 'owner' || m.role === 'admin') continue;
    // Only these can make a person a board's manager: a grant to them or their team, or a folder they manage that holds it.
    const boards = new Set<bigint>();
    for (const g of ctx.db.workspaceBoardGrant.member.filter(ctx.sender)) if (g.role === 'manager') boards.add(g.boardId);
    for (const teamId of teamIds) for (const g of ctx.db.workspaceTeamGrant.teamId.filter(teamId)) if (g.role === 'manager') boards.add(g.boardId);
    for (const [id, { role }] of out) if (role === 'manager') {
      for (const row of ctx.db.boardFolder.folderId.filter(id)) boards.add(row.boardId);
      for (const row of ctx.db.historyFolder.folderId.filter(id)) for (const v of ctx.db.architectureVersion.historyId.filter(row.historyId)) boards.add(v.boardId);
    }
    for (const boardId of boards) {
      // A branch's creator manages it with only editor on the base, so only a board filed in its own right counts.
      if (ctx.db.boardWorkspace.boardId.find(boardId)?.workspaceId !== m.workspaceId || isBranch(ctx.db.architectureVersion.boardId.find(boardId))) continue;
      const chain = folderChain(find, folderOfBoard(ctx, boardId), m.workspaceId);
      if (chain.some(f => !out.has(f.id)) && humanBoardRole(ctx, boardId) === 'manager') for (const f of chain) if (!out.has(f.id)) out.set(f.id, { folder: f, role: '' });
    }
  }
  return out;
}

export function folderFeatures(db: any, hooks: any): any {
  const reducer = hooks.reducer;
  const human = (ctx: any) => requireHuman(ctx, hooks.isHuman, 'folder rule');
  const find = (ctx: any) => (id: bigint) => ctx.db.folder.id.find(id);
  const children = (ctx: any) => (id: bigint) => [...ctx.db.folder.parentId.filter(id)].map((f: any) => f.id);
  const tooDeep = () => new SenderError(`folder rule: folders nest at most ${LIMITS.folderDepth} levels deep`);
  // A folder the sender holds at least `need` on; one they cannot see at all reads as missing.
  const held = (ctx: any, folderId: bigint, need: 'editor' | 'manager', action: string) => {
    human(ctx);
    const folder = ctx.db.folder.id.find(folderId);
    const rank = folder ? roleRank(folderRole(ctx, folderId)) : 0;
    if (rank === 0) throw new SenderError('folder rule: folder is unavailable');
    if (rank < roleRank(need)) throw new SenderError(`folder rule: only a folder ${need} can ${action}`);
    return folder;
  };
  // Where a new or moved item lands: the root takes any full member, a folder needs its editor. Returns the destination's depth.
  const destination = (ctx: any, workspaceId: bigint, parentId: bigint): number => {
    const member = membership(ctx, workspaceId);
    if (!ctx.db.workspace.id.find(workspaceId) || !member) throw new SenderError('folder rule: workspace is unavailable');
    if (parentId === 0n) {
      if (member.role === 'guest') throw new SenderError('folder rule: guests cannot file at the workspace root');
      return 0;
    }
    const parent = ctx.db.folder.id.find(parentId);
    const rank = parent?.workspaceId === workspaceId ? roleRank(folderRole(ctx, parentId)) : 0;
    if (rank === 0) throw new SenderError('folder rule: parent folder is unavailable');
    if (rank < roleRank('editor')) throw new SenderError('folder rule: only a folder editor can add to it');
    return folderChain(find(ctx), parentId, workspaceId).length;
  };
  const named = (value: string) => { try { return folderName(value); } catch (e) { throw new SenderError((e as Error).message); } };
  const grantRole = (role: string) => { if (role && roleRank(role) === 0) throw new SenderError('folder rule: folder role must be viewer, editor or manager'); };
  const upsert = (ctx: any, key: 'folderGrant' | 'folderTeamGrant', folderId: bigint, same: (g: any) => boolean, row: any, role: string) => {
    for (const g of [...ctx.db[key].folderId.filter(folderId)].filter(same)) ctx.db[key].id.delete(g.id);
    if (role) ctx.db[key].insert({ id: 0n, folderId, ...row, role });
  };
  const place = (ctx: any, key: 'boardFolder' | 'historyFolder', row: any) => {
    const column = key === 'boardFolder' ? 'boardId' : 'historyId';
    ctx.db[key][column].delete(row[column]);
    if (row.folderId !== 0n) ctx.db[key].insert(row);
  };
  const retag = (ctx: any, key: 'boardTag' | 'folderTag', column: 'boardId' | 'folderId', rowId: bigint, values: string[]) => {
    let tags: string[];
    try { tags = tagList(values); } catch (e) { throw new SenderError((e as Error).message); }
    for (const row of [...ctx.db[key][column].filter(rowId)]) ctx.db[key].id.delete(row.id);
    for (const tag of tags) ctx.db[key].insert({ id: 0n, [column]: rowId, tag });
  };
  const MyFolder = t.row('MyFolder', { id: t.u64().primaryKey(), workspaceId: t.u64(), parentId: t.u64(), name: t.string(), defaultRole: t.string(), role: t.string() });
  const MyBoardFolder = t.row('MyBoardFolder', { boardId: t.u64().primaryKey(), folderId: t.u64() });
  const grantsOf = (key: 'folderGrant' | 'folderTeamGrant') => (ctx: any) => [...myFolders(ctx).keys()].flatMap(id => [...ctx.db[key].folderId.filter(id)]);
  return {
    createFolder: reducer({ workspaceId: t.u64(), parentId: t.u64(), name: t.string() }, (ctx: any, args: any) => {
      human(ctx);
      const member = membership(ctx, args.workspaceId);
      if (!ctx.db.workspace.id.find(args.workspaceId) || !member) throw new SenderError('folder rule: workspace is unavailable');
      if (member.role === 'guest') throw new SenderError('folder rule: guests cannot create folders');
      if (destination(ctx, args.workspaceId, args.parentId) + 1 > LIMITS.folderDepth) throw tooDeep();
      if ([...ctx.db.folder.workspaceId.filter(args.workspaceId)].length >= LIMITS.foldersPerWorkspace) throw new SenderError(`folder rule: a workspace holds at most ${LIMITS.foldersPerWorkspace} folders`);
      const folder = ctx.db.folder.insert({ id: 0n, workspaceId: args.workspaceId, parentId: args.parentId, name: named(args.name), defaultRole: 'none', createdBy: ctx.sender, createdAt: ctx.timestamp });
      ctx.db.folderGrant.insert({ id: 0n, folderId: folder.id, member: ctx.sender, role: 'manager' });
    }),
    renameFolder: reducer({ folderId: t.u64(), name: t.string() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'editor', 'rename it');
      ctx.db.folder.id.update({ ...folder, name: named(args.name) });
    }),
    // Its boards and folders move up to its parent, so nobody gains access; what this folder granted goes.
    deleteFolder: reducer({ folderId: t.u64() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'manager', 'delete it');
      for (const child of [...ctx.db.folder.parentId.filter(folder.id)]) ctx.db.folder.id.update({ ...child, parentId: folder.parentId });
      for (const row of [...ctx.db.boardFolder.folderId.filter(folder.id)]) place(ctx, 'boardFolder', { ...row, folderId: folder.parentId });
      for (const row of [...ctx.db.historyFolder.folderId.filter(folder.id)]) place(ctx, 'historyFolder', { ...row, folderId: folder.parentId });
      for (const key of ['folderGrant', 'folderTeamGrant', 'folderTag'] as const) for (const row of [...ctx.db[key].folderId.filter(folder.id)]) ctx.db[key].id.delete(row.id);
      ctx.db.folder.id.delete(folder.id);
    }),
    moveFolder: reducer({ folderId: t.u64(), parentId: t.u64() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'manager', 'move it');
      if (wouldCycle(find(ctx), folder.id, args.parentId)) throw new SenderError('folder rule: a folder cannot move inside itself');
      if (destination(ctx, folder.workspaceId, args.parentId) + subtreeDepth(children(ctx), folder.id) > LIMITS.folderDepth) throw tooDeep();
      ctx.db.folder.id.update({ ...folder, parentId: args.parentId });
    }),
    // A snapshot files its whole history, so the mover must manage every snapshot in it.
    moveBoardToFolder: reducer({ boardId: t.u64(), folderId: t.u64() }, (ctx: any, args: any) => {
      human(ctx);
      const scope = ctx.db.boardWorkspace.boardId.find(args.boardId);
      const version = ctx.db.architectureVersion.boardId.find(args.boardId);
      const historyId = version?.assertionMode === 'fact' ? version.historyId : 0n;
      const boards = historyId === 0n ? [args.boardId] : [...ctx.db.architectureVersion.historyId.filter(historyId)].filter((v: any) => v.assertionMode === 'fact').map((v: any) => v.boardId);
      if (!scope || boards.some((id: bigint) => humanBoardRole(ctx, id) !== 'manager')) throw new SenderError('folder rule: only a board manager can move it');
      if (isBranch(version)) throw new SenderError('folder rule: a branch stays with its board');
      destination(ctx, scope.workspaceId, args.folderId);
      if (historyId === 0n) place(ctx, 'boardFolder', { boardId: args.boardId, folderId: args.folderId });
      else place(ctx, 'historyFolder', { historyId, folderId: args.folderId });
    }),
    createFolderBoard: reducer({ folderId: t.u64(), name: t.string(), requestKey: t.string() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'editor', 'add boards to it');
      if (membership(ctx, folder.workspaceId)?.role === 'guest') throw new SenderError('folder rule: guests cannot create boards');
      // A retry finds its board by request key and leaves it wherever it has been moved since.
      const fresh = !ctx.db.boardCreation.requestKey.find(args.requestKey);
      hooks.createBoard(ctx, args, ctx.db.workspace.id.find(folder.workspaceId));
      if (fresh) place(ctx, 'boardFolder', { boardId: ctx.db.boardCreation.requestKey.find(args.requestKey).boardId, folderId: folder.id });
    }),
    setFolderAccess: reducer({ folderId: t.u64(), role: t.string() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'manager', 'change its access');
      if (!['none', 'viewer', 'editor'].includes(args.role)) throw new SenderError('folder rule: workspace access must be none, viewer or editor');
      ctx.db.folder.id.update({ ...folder, defaultRole: args.role });
    }),
    setFolderMember: reducer({ folderId: t.u64(), member: t.identity(), role: t.string() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'manager', 'change its access');
      grantRole(args.role);
      if (args.role && !membership(ctx, folder.workspaceId, args.member)) throw new SenderError('folder rule: invite this person to the workspace first');
      upsert(ctx, 'folderGrant', folder.id, (g: any) => g.member.isEqual(args.member), { member: args.member }, args.role);
    }),
    setFolderTeam: reducer({ folderId: t.u64(), teamId: t.u64(), role: t.string() }, (ctx: any, args: any) => {
      const folder = held(ctx, args.folderId, 'manager', 'change its access');
      if (ctx.db.workspace.id.find(folder.workspaceId)?.personal) throw new SenderError('folder rule: share folders with teams in a shared workspace');
      grantRole(args.role);
      if (ctx.db.workspaceTeam.id.find(args.teamId)?.workspaceId !== folder.workspaceId) throw new SenderError('folder rule: folder and team must belong to the same workspace');
      upsert(ctx, 'folderTeamGrant', folder.id, (g: any) => g.teamId === args.teamId, { teamId: args.teamId }, args.role);
    }),
    // Tags grant nothing; they sort and find what the tagger can already edit.
    setBoardTags: reducer({ boardId: t.u64(), tags: t.array(t.string()) }, (ctx: any, args: any) => {
      requireHuman(ctx, hooks.isHuman, 'tag rule');
      const scope = ctx.db.boardWorkspace.boardId.find(args.boardId);
      const rank = scope && membership(ctx, scope.workspaceId) ? roleRank(humanBoardRole(ctx, args.boardId)) : 0;
      if (rank === 0) throw new SenderError('tag rule: board is unavailable');
      if (rank < roleRank('editor')) throw new SenderError('tag rule: only a board editor can tag it');
      retag(ctx, 'boardTag', 'boardId', args.boardId, args.tags);
    }),
    setFolderTags: reducer({ folderId: t.u64(), tags: t.array(t.string()) }, (ctx: any, args: any) => {
      held(ctx, args.folderId, 'editor', 'tag it');
      retag(ctx, 'folderTag', 'folderId', args.folderId, args.tags);
    }),
    myFolders: db.view({ name: 'my_folders', public: true }, t.array(MyFolder), (ctx: any) => [...myFolders(ctx).values()].map(({ folder: f, role }) => ({ id: f.id, workspaceId: f.workspaceId, parentId: f.parentId, name: f.name, defaultRole: f.defaultRole, role }))),
    myFolderGrants: db.view({ name: 'my_folder_grants', public: true }, t.array(folderTables.folderGrant.rowType), grantsOf('folderGrant')),
    myFolderTeamGrants: db.view({ name: 'my_folder_team_grants', public: true }, t.array(folderTables.folderTeamGrant.rowType), grantsOf('folderTeamGrant')),
    myFolderTags: db.view({ name: 'my_folder_tags', public: true }, t.array(folderTables.folderTag.rowType), (ctx: any) => [...myFolders(ctx, false)].flatMap(([id]) => [...ctx.db.folderTag.folderId.filter(id)])),
    myBoardFolders: db.view({ name: 'my_board_folders', public: true }, t.array(MyBoardFolder), (ctx: any) => {
      const mine = myFolders(ctx);
      if (mine.size === 0) return [];
      return [...hooks.readableBoardIds(ctx) as Set<bigint>].flatMap(boardId => { const folderId = folderOfBoard(ctx, boardId); return mine.has(folderId) ? [{ boardId, folderId }] : []; });
    }),
    // Tags are for members of the board's workspace: link visitors, agents and outside readers of a public board get none.
    myBoardTags: db.view({ name: 'my_board_tags', public: true }, t.array(folderTables.boardTag.rowType), (ctx: any) => {
      const workspaces = new Set(isPerson(ctx, ctx.sender) ? [...ctx.db.workspaceMember.member.filter(ctx.sender)].map((m: any) => m.workspaceId) : []);
      if (workspaces.size === 0) return [];
      return [...hooks.readableBoardIds(ctx) as Set<bigint>].filter(id => workspaces.has(ctx.db.boardWorkspace.boardId.find(id)?.workspaceId)).flatMap(id => [...ctx.db.boardTag.boardId.filter(id)]);
    }),
  };
}
