import { writable } from 'svelte/store';
import type { MyFolder, MyBoardFolder, FolderGrant, FolderTeamGrant, BoardTag, FolderTag, MyBoard, MyWorkspaceMember, WorkspaceTeam } from '../module_bindings/types';
import type { ArchitectureVersion } from './history';
import { memberLabel } from './workspaces';
export type { MyFolder, FolderGrant, FolderTeamGrant };

export const myFolders = writable<MyFolder[]>([]);
export const boardFolders = writable<Map<bigint, bigint>>(new Map());
export const folderGrants = writable<FolderGrant[]>([]);
export const folderTeamGrants = writable<FolderTeamGrant[]>([]);
export const boardTags = writable<Map<bigint, string[]>>(new Map());
export const folderTags = writable<Map<bigint, string[]>>(new Map());

export function resetFolders(): void {
  myFolders.set([]);
  boardFolders.set(new Map());
  folderGrants.set([]);
  folderTeamGrants.set([]);
  boardTags.set(new Map());
  folderTags.set(new Map());
}

const tagMap = (rows: (BoardTag | FolderTag)[], key: (row: BoardTag | FolderTag) => bigint) => {
  const out = new Map<bigint, string[]>();
  for (const row of rows) out.set(key(row), [...(out.get(key(row)) ?? []), row.tag]);
  return out;
};

/** Own subscription: a server without the folder views still lists boards. */
export function attachFolders(c: import('../module_bindings').DbConnection, stale: () => boolean): void {
  if (!('myFolders' in c.db)) return;
  const rebuild = () => {
    if (stale()) return;
    myFolders.set([...c.db.myFolders.iter()]);
    boardFolders.set(new Map([...c.db.myBoardFolders.iter()].map((r: MyBoardFolder) => [r.boardId, r.folderId])));
    folderGrants.set([...c.db.myFolderGrants.iter()]);
    folderTeamGrants.set([...c.db.myFolderTeamGrants.iter()]);
    boardTags.set(tagMap([...c.db.myBoardTags.iter()], r => (r as BoardTag).boardId));
    folderTags.set(tagMap([...c.db.myFolderTags.iter()], r => (r as FolderTag).folderId));
  };
  let queued = false;
  const sync = () => {
    if (queued) return;
    queued = true;
    queueMicrotask(() => { queued = false; rebuild(); });
  };
  const views = [c.db.myFolders, c.db.myBoardFolders, c.db.myFolderGrants, c.db.myFolderTeamGrants, c.db.myBoardTags, c.db.myFolderTags];
  for (const table of views) {
    table.onInsert(sync);
    table.onUpdate(sync);
    table.onDelete(sync);
  }
  c.subscriptionBuilder()
    .onApplied(() => rebuild())
    .onError(() => { if (!stale()) resetFolders(); })
    .subscribe(['my_folders', 'my_board_folders', 'my_folder_grants', 'my_folder_team_grants', 'my_board_tags', 'my_folder_tags'].map(t => `SELECT * FROM ${t}`));
}

export type FolderNode = { folder: MyFolder; depth: number; children: FolderNode[] };

export function folderTree(folders: MyFolder[], workspaceId: bigint): FolderNode[] {
  const inWorkspace = folders.filter(f => f.workspaceId === workspaceId);
  const ids = new Set(inWorkspace.map(f => f.id));
  const build = (parentId: bigint | null, depth: number): FolderNode[] =>
    inWorkspace
      .filter(f => (parentId === null ? !ids.has(f.parentId) : f.parentId === parentId))
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(folder => ({ folder, depth, children: build(folder.id, depth + 1) }));
  return build(null, 0);
}

/** Root first; stops at a parent the person cannot see. */
export function folderPath(folders: MyFolder[], folderId: bigint): MyFolder[] {
  const byId = new Map(folders.map(f => [f.id, f]));
  const path: MyFolder[] = [];
  for (let f = byId.get(folderId); f && !path.includes(f); f = byId.get(f.parentId)) path.unshift(f);
  return path;
}

/** A placement in a folder not (yet) visible counts as top level, so a board is never lost. */
export const placedIn = (placement: Map<bigint, bigint>, visible: ReadonlySet<bigint>, boardId: bigint) => {
  const id = placement.get(boardId) ?? 0n;
  return visible.has(id) ? id : 0n;
};

export function boardsIn(boards: MyBoard[], placement: Map<bigint, bigint>, visible: ReadonlySet<bigint>, workspaceOf: (boardId: bigint) => bigint, workspaceId: bigint, folderId: bigint): MyBoard[] {
  return boards.filter(b => workspaceOf(b.boardId) === workspaceId && placedIn(placement, visible, b.boardId) === folderId);
}

const HUES = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
export function tagHue(tag: string): string {
  let h = 0;
  for (const ch of tag) h = (h * 31 + ch.codePointAt(0)!) >>> 0;
  return HUES[h % HUES.length];
}

export function tagCounts(boards: MyBoard[], tags: Map<bigint, string[]>): { tag: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const b of boards) for (const tag of new Set(tags.get(b.boardId) ?? [])) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  return [...counts].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export type RoleChange = { key: string; from: string; to: string };
export type AudienceChange = { gains: string[]; loses: string[]; stronger: RoleChange[]; weaker: RoleChange[] };
/** Who reaches a board (or, with `self`, the folder `from` and all inside it) after a move from `from` to `to`, by the strongest role each audience gets.
 * A folder above the visible chain may share it too: the key 'above' gains or loses. */
export function audienceChange(from: bigint, to: bigint, folders: MyFolder[], grants: FolderGrant[], teamGrants: FolderTeamGrant[], self = false): AudienceChange {
  const reach = (path: MyFolder[], hidden: boolean) => {
    const ids = new Set(path.map(f => f.id));
    const roles = new Map<string, string>();
    const add = (key: string, role: string) => { if ((RANK[role] ?? 0) > (RANK[roles.get(key) ?? ''] ?? 0)) roles.set(key, role); };
    for (const f of path) add('everyone', f.defaultRole);
    for (const g of grants) if (ids.has(g.folderId)) add(`member:${g.member.toHexString()}`, g.role);
    for (const g of teamGrants) if (ids.has(g.folderId)) add(`team:${g.teamId}`, g.role);
    if (hidden) roles.set('above', '');
    return roles;
  };
  // a moved folder keeps its own grants: only the chain above it changes
  const fromPath = folderPath(folders, from), toPath = folderPath(folders, to);
  const a = reach(self ? fromPath.slice(0, -1) : fromPath, hiddenAbove(fromPath)), b = reach(toPath, hiddenAbove(toPath));
  const shifts = (up: boolean) => [...b].filter(([k, r]) => k !== 'above' && a.has(k) && (RANK[r] - RANK[a.get(k)!]) * (up ? 1 : -1) > 0).map(([key, to]) => ({ key, from: a.get(key)!, to })).sort((x, y) => x.key.localeCompare(y.key));
  return {
    // a hidden folder above either end may grant anyone, so it is named on that side whatever the other holds
    gains: [...b.keys()].filter(k => k === 'above' || !a.has(k)).sort(),
    loses: [...a.keys()].filter(k => k === 'above' || !b.has(k)).sort(),
    stronger: shifts(true),
    weaker: shifts(false),
  };
}

/** Boards in each folder and every folder below it, placed as boardsIn places them. */
export function folderCounts(boards: MyBoard[], placement: Map<bigint, bigint>, visible: ReadonlySet<bigint>, folders: MyFolder[]): Map<bigint, number> {
  const counts = new Map<bigint, number>();
  for (const b of boards) for (const f of folderPath(folders, placedIn(placement, visible, b.boardId))) counts.set(f.id, (counts.get(f.id) ?? 0) + 1);
  return counts;
}

export type BranchLine = { board: MyBoard; status: string };
const baseOf = (v: ArchitectureVersion | undefined) => (v?.assertionMode === 'intent' && v.baseBoardId ? v.baseBoardId : 0n);

/** A branch whose base is in the list rides on the base's tile; one whose base is not shown keeps its own. */
export function withBranches(boards: MyBoard[], versions: Map<bigint, ArchitectureVersion>): { tiles: MyBoard[]; branches: Map<bigint, BranchLine[]> } {
  const listed = new Set(boards.map(b => b.boardId));
  const branches = new Map<bigint, BranchLine[]>();
  const tiles = boards.filter(b => {
    const v = versions.get(b.boardId), base = baseOf(v);
    if (!listed.has(base)) return true;
    branches.set(base, [...(branches.get(base) ?? []), { board: b, status: v!.status }]);
    return false;
  });
  return { tiles, branches };
}

/** audienceChange keys as people read them. */
export function audienceNames(keys: string[], members: MyWorkspaceMember[], teams: WorkspaceTeam[], workspaceName: string): string[] {
  return keys.map(key => {
    if (key === 'everyone') return `everyone in ${workspaceName}`;
    if (key === 'above') return ABOVE;
    const [kind, id] = key.split(':');
    if (kind === 'team') { const t = teams.find(t => t.id.toString() === id); return t ? `${t.name} team` : `team ${id}`; }
    const m = members.find(m => m.member.toHexString() === id);
    return m ? memberLabel(m) : `Member ${id.slice(-8)}`;
  });
}

/** An audienceChange as the lines the move dialog shows. */
export function changeLines(c: AudienceChange, members: MyWorkspaceMember[], teams: WorkspaceTeam[], workspaceName: string): { gains: string[]; loses: string[]; stronger: string[]; weaker: string[] } {
  const names = (keys: string[]) => audienceNames(keys, members, teams, workspaceName);
  const shift = (list: RoleChange[]) => list.map(r => `${names([r.key])[0]} (${VERB[r.from]} → ${VERB[r.to]})`);
  return { gains: names(c.gains), loses: names(c.loses), stronger: shift(c.stronger), weaker: shift(c.weaker) };
}

export const FOLDER_DEPTH = 5;
/** Where a board goes, or with `folderId` that folder: the root for a full member and any folder the person edits;
 * a folder never into itself, a folder inside it, or past FOLDER_DEPTH levels.
 * shortcut: depth counts only the folders this person sees, so a hidden folder above may still make the module refuse. */
export function moveTargets(folders: MyFolder[], root: boolean, folderId?: bigint): bigint[] {
  const ids = [...(root ? [0n] : []), ...folders.filter(f => f.role === 'editor' || f.role === 'manager').map(f => f.id)];
  if (folderId === undefined) return ids;
  const depth = (id: bigint): number => 1 + Math.max(0, ...folders.filter(f => f.parentId === id && f.id !== id).map(f => depth(f.id)));
  const levels = depth(folderId);
  return ids.filter(id => { const path = folderPath(folders, id); return !path.some(f => f.id === folderId) && path.length + levels <= FOLDER_DEPTH; });
}

/** Mirrors the module: a full member adds at the top level, a folder editor or manager inside a folder. */
export const canAddTo = (folder: MyFolder | undefined, workspaceRole: string): boolean =>
  workspaceRole !== '' && workspaceRole !== 'guest' && (!folder || folder.role === 'editor' || folder.role === 'manager');


export const RANK: Record<string, number> = { viewer: 1, editor: 2, manager: 3 };
const VERB: Record<string, string> = { viewer: 'view', editor: 'edit', manager: 'manage' };
/** True when the folder itself (not the folders above it) grants anyone access. */
export const grantsOn = (f: MyFolder, grants: FolderGrant[], teamGrants: FolderTeamGrant[]) =>
  f.defaultRole !== 'none' || grants.some(g => g.folderId === f.id) || teamGrants.some(g => g.folderId === f.id);

/** Owners and admins manage every folder anyway, so a grant to one (a folder's creator gets one) shares nothing. */
export function withoutAdmins(grants: FolderGrant[], members: MyWorkspaceMember[]): FolderGrant[] {
  const admins = new Set(members.filter(m => m.role === 'owner' || m.role === 'admin').map(m => m.member.toHexString()));
  return grants.filter(g => !admins.has(g.member.toHexString()));
}

export const ABOVE = 'anyone with access to a folder above';
/** True when the chain goes on above what this person can see: a folder they have no role on may share it too. */
export const hiddenAbove = (chain: MyFolder[]) => chain.length > 0 && chain[0].parentId !== 0n;

/** What a folder and every folder above it share, strongest role per audience, named by the nearest folder that grants.
 * No folder when only a hidden folder above may share it. */
export function sharedThrough(folders: MyFolder[], folderId: bigint, allGrants: FolderGrant[], teamGrants: FolderTeamGrant[], teams: WorkspaceTeam[], workspaceName: string, members: MyWorkspaceMember[] = []): { folder: MyFolder | undefined; text: string } | null {
  const grants = withoutAdmins(allGrants, members);
  const chain = folderPath(folders, folderId);
  const via = chain.findLast(f => grantsOn(f, grants, teamGrants));
  const hidden = hiddenAbove(chain);
  if (!via) return hidden ? { folder: undefined, text: '' } : null;
  const ids = new Set(chain.map(f => f.id));
  const strongest = (into: Map<string, string>, key: string, role: string) => { if ((RANK[role] ?? 0) > (RANK[into.get(key) ?? ''] ?? 0)) into.set(key, role); };
  const everyone = new Map<string, string>(), byTeam = new Map<string, string>(), byPerson = new Map<string, string>();
  for (const f of chain) strongest(everyone, '', f.defaultRole);
  for (const g of teamGrants) if (ids.has(g.folderId)) strongest(byTeam, g.teamId.toString(), g.role);
  for (const g of grants) if (ids.has(g.folderId)) strongest(byPerson, g.member.toHexString(), g.role);
  const teamLabel = (id: string) => { const t = teams.find(t => t.id.toString() === id); return t ? `${t.name} team` : `team ${id}`; };
  const people = ['manager', 'editor', 'viewer'].map(role => [role, [...byPerson.values()].filter(r => r === role).length] as const).filter(([, n]) => n > 0);
  const phrases = [
    ...[...everyone.values()].map(role => `everyone in ${workspaceName} can ${VERB[role]}`),
    ...[...byTeam].map(([id, role]) => `${teamLabel(id)} can ${VERB[role]}`).sort((a, b) => a.localeCompare(b)),
    ...people.map(([role, n]) => `${n} ${n === 1 ? 'person' : 'people'} can ${VERB[role]}`),
  ];
  return { folder: via, text: [...phrases, ...(hidden ? [`and ${ABOVE}`] : [])].join(' · ') };
}

/** The folder page's line, or the board inspector's. */
export const shareLine = (s: { folder: MyFolder | undefined; text: string }, on: 'folder' | 'board') =>
  `${on === 'board' ? 'Also shared' : 'Shared'} through ${s.folder ? `${on === 'board' ? 'folder ' : ''}${s.folder.name}: ${s.text}` : 'a folder above'}`;

export type Inherited = { role: string; folder: MyFolder };
/** The strongest role a folder chain (root first) gives everyone in the workspace, named by the nearest folder giving it. */
export const everyoneThrough = (path: MyFolder[]): Inherited | undefined =>
  path.reduce<Inherited | undefined>((best, f) => ((RANK[f.defaultRole] ?? 0) > 0 && (RANK[f.defaultRole] ?? 0) >= (RANK[best?.role ?? ''] ?? 0) ? { role: f.defaultRole, folder: f } : best), undefined);
/** The strongest role each audience gets from the folders above `folderId` (not from it), named by the nearest folder giving it. */
export function inheritedRoles(folders: MyFolder[], folderId: bigint, grants: FolderGrant[], teamGrants: FolderTeamGrant[]): { everyone?: Inherited; teams: Map<string, Inherited>; people: Map<string, Inherited> } {
  const above = folderPath(folders, folderId).filter(f => f.id !== folderId);
  const out = { everyone: undefined as Inherited | undefined, teams: new Map<string, Inherited>(), people: new Map<string, Inherited>() };
  // root first, so on a tie the deeper (nearer) folder wins
  const keep = (old: Inherited | undefined, role: string, folder: MyFolder) => ((RANK[role] ?? 0) > 0 && (RANK[role] ?? 0) >= (RANK[old?.role ?? ''] ?? 0) ? { role, folder } : old);
  for (const f of above) {
    out.everyone = keep(out.everyone, f.defaultRole, f);
    for (const g of teamGrants) if (g.folderId === f.id) { const k = g.teamId.toString(), v = keep(out.teams.get(k), g.role, f); if (v) out.teams.set(k, v); }
    for (const g of grants) if (g.folderId === f.id) { const k = g.member.toHexString(), v = keep(out.people.get(k), g.role, f); if (v) out.people.set(k, v); }
  }
  return out;
}

/** The boards a list shows as tiles: a branch whose base is in the list rides on the base. Every count counts these. */
export const tilesOf = (boards: MyBoard[], versions: Map<bigint, ArchitectureVersion>) => withBranches(boards, versions).tiles;
