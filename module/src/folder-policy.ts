import { LIMITS } from './limits.ts';
import { strongestRole, workspaceName } from './workspace-policy.ts';

export type FolderRow = { id: bigint; workspaceId: bigint; parentId: bigint; defaultRole: string };
export type RoleInputs = { workspace: string; team: string; direct: string };

export function tagName(value: string): string {
  const tag = value.trim().replace(/^#/, '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!tag || tag.length > LIMITS.tagLength || /[\x00-\x1f\x7f]/.test(tag)) throw new Error(`tag rule: use a tag of 1–${LIMITS.tagLength} characters without control characters`);
  return tag;
}

export function tagList(values: string[]): string[] {
  const tags = [...new Set(values.map(tagName))];
  if (tags.length > LIMITS.tagsPerItem) throw new Error(`tag rule: use at most ${LIMITS.tagsPerItem} tags`);
  return tags;
}

export function folderName(value: string): string {
  try { return workspaceName(value); } catch (e) { throw new Error((e as Error).message.replace(/^workspace rule:/, 'folder rule:').replace('a name', 'a folder name')); }
}

export function folderChain(find: (id: bigint) => FolderRow | undefined, folderId: bigint, workspaceId: bigint): FolderRow[] {
  const chain: FolderRow[] = [];
  const seen = new Set<bigint>();
  for (let id = folderId; chain.length < LIMITS.folderDepth && !seen.has(id); id = chain[chain.length - 1].parentId) {
    const row = find(id);
    if (!row || row.workspaceId !== workspaceId) break;
    seen.add(id);
    chain.push(row);
  }
  return chain;
}

export function chainInputs(chain: FolderRow[], grantsOf: (folderId: bigint) => { direct: string; team: string }): RoleInputs {
  const grants = chain.map(f => grantsOf(f.id));
  return {
    workspace: strongestRole(...chain.map(f => f.defaultRole)),
    team: strongestRole(...grants.map(g => g.team)),
    direct: strongestRole(...grants.map(g => g.direct)),
  };
}

/** True when `newParentId` is the folder or one of its descendants. */
export function wouldCycle(find: (id: bigint) => FolderRow | undefined, folderId: bigint, newParentId: bigint): boolean {
  const seen = new Set<bigint>();
  for (let id = newParentId; id !== 0n && !seen.has(id); id = find(id)?.parentId ?? 0n) {
    if (id === folderId) return true;
    seen.add(id);
  }
  return false;
}

/** Levels in the subtree, counting the folder itself. */
export function subtreeDepth(childrenOf: (id: bigint) => bigint[], folderId: bigint, seen = new Set<bigint>()): number {
  if (seen.has(folderId)) return 0;
  seen.add(folderId);
  return 1 + Math.max(0, ...childrenOf(folderId).map(c => subtreeDepth(childrenOf, c, seen)));
}
