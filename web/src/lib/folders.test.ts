import { beforeEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { Identity } from 'spacetimedb';
import { attachFolders, resetFolders, myFolders, folderTree, folderPath, boardsIn, tagHue, tagCounts, audienceChange } from './folders';
import { myBoard } from './test-rows';

const folder = (id: bigint, parentId: bigint, name: string, defaultRole = 'none') => ({ id, workspaceId: 1n, parentId, name, defaultRole, role: 'manager' });
beforeEach(resetFolders);

describe('folders', () => {
  it('builds a sorted tree and treats an unseen parent as a root', () => {
    const tree = folderTree([folder(3n, 1n, 'b'), folder(2n, 1n, 'a'), folder(1n, 99n, 'top'), folder(4n, 2n, 'deep')], 1n);
    expect(tree.map(n => n.folder.name)).toEqual(['top']);
    expect(tree[0].children.map(n => n.folder.name)).toEqual(['a', 'b']);
    expect(tree[0].children[0].children[0]).toMatchObject({ depth: 2 });
  });
  it('gives the path root first', () => {
    const fs = [folder(1n, 0n, 'root'), folder(2n, 1n, 'mid'), folder(3n, 2n, 'leaf')];
    expect(folderPath(fs, 3n).map(f => f.name)).toEqual(['root', 'mid', 'leaf']);
  });
  it('lists a board with no visible folder at the top level', () => {
    const boards = [myBoard({ boardId: 1n }), myBoard({ boardId: 2n }), myBoard({ boardId: 3n })];
    const placement = new Map([[2n, 7n]]);
    expect(boardsIn(boards, placement, new Set([7n]), () => 1n, 1n, 0n).map(b => b.boardId)).toEqual([1n, 3n]);
    expect(boardsIn(boards, placement, new Set([7n]), () => 1n, 1n, 7n).map(b => b.boardId)).toEqual([2n]);
    expect(boardsIn(boards, placement, new Set([7n]), () => 2n, 1n, 0n)).toEqual([]);
  });
  it('keeps a board whose placement folder is not visible at the top level', () => {
    const boards = [myBoard({ boardId: 1n })];
    const placement = new Map([[1n, 9n]]);
    const visible = new Set([1n, 2n]);
    expect(boardsIn(boards, placement, visible, () => 1n, 1n, 0n).map(b => b.boardId)).toEqual([1n]);
    for (const id of [1n, 2n, 9n]) expect(boardsIn(boards, placement, visible, () => 1n, 1n, id)).toEqual([]);
  });
  it('gives one tag the same hue every time and only palette hues', () => {
    const palette = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];
    expect(tagHue('payments')).toBe(tagHue('payments'));
    for (const t of ['a', 'payments', 'infra', 'ü', '']) expect(palette).toContain(tagHue(t));
    expect(new Set(Array.from({ length: 20 }, (_, i) => tagHue(`tag-${i}`))).size).toBeGreaterThanOrEqual(3);
  });
  it('counts tags over the boards given', () => {
    const boards = [myBoard({ boardId: 1n }), myBoard({ boardId: 2n })];
    const tags = new Map([[1n, ['b', 'a']], [2n, ['b']], [3n, ['z']]]);
    expect(tagCounts(boards, tags)).toEqual([{ tag: 'b', count: 2 }, { tag: 'a', count: 1 }]);
  });
  it('names who gains and who loses access on a move', () => {
    const alice = Identity.fromString('aa'.repeat(32));
    const fs = [folder(1n, 0n, 'x'), folder(2n, 0n, 'y', 'viewer'), folder(3n, 2n, 'y2')];
    const grants = [{ id: 1n, folderId: 1n, member: alice, role: 'editor' }];
    const teams = [{ id: 1n, folderId: 3n, teamId: 5n, role: 'viewer' }];
    expect(audienceChange(1n, 3n, fs, grants, teams)).toEqual({ gains: ['everyone', 'team:5'], loses: [`member:${alice.toHexString()}`] });
    expect(audienceChange(0n, 1n, fs, grants, teams).gains).toEqual([`member:${alice.toHexString()}`]);
  });
  it('attachFolders does nothing when the server has no folder views', () => {
    expect(() => attachFolders({ db: {} } as never, () => false)).not.toThrow();
    expect(get(myFolders)).toEqual([]);
  });
});
