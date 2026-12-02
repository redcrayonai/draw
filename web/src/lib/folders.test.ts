import { beforeEach, describe, expect, it } from 'vitest';
import { get } from 'svelte/store';
import { Identity } from 'spacetimedb';
import { attachFolders, resetFolders, myFolders, folderTree, folderPath, boardsIn, tagHue, tagCounts, audienceChange, folderCounts, withBranches, audienceNames, canAddTo, sharedThrough, shareLine, inheritedRoles, tilesOf, changeLines, moveTargets, everyoneThrough, RANK } from './folders';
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
    expect(audienceChange(1n, 3n, fs, grants, teams)).toEqual({ gains: ['everyone', 'team:5'], loses: [`member:${alice.toHexString()}`], stronger: [], weaker: [] });
    expect(audienceChange(0n, 1n, fs, grants, teams).gains).toEqual([`member:${alice.toHexString()}`]);
  });
  it('names a folder above, hidden from the mover, as gaining or losing access', () => {
    // Payments (1) is hidden: the mover edits only Checkout (2) inside it, and Platform (3) at the top
    const fs = [{ ...folder(2n, 1n, 'Checkout'), role: 'editor' }, folder(3n, 0n, 'Platform')];
    const into = audienceChange(0n, 2n, fs, [], []);
    expect(into).toEqual({ gains: ['above'], loses: [], stronger: [], weaker: [] });
    expect(changeLines(into, [], [], 'Acme').gains).toEqual(['anyone with access to a folder above']);
    expect(audienceChange(2n, 3n, fs, [], []).loses).toEqual(['above']);
  });
  it('says which audiences get a stronger or weaker role, and nothing for an unchanged move', () => {
    const fs = [folder(1n, 0n, 'View'), folder(2n, 0n, 'Manage'), folder(3n, 0n, 'Also view')];
    const teamGrants = [{ id: 1n, folderId: 1n, teamId: 5n, role: 'viewer' }, { id: 2n, folderId: 2n, teamId: 5n, role: 'manager' }, { id: 3n, folderId: 3n, teamId: 5n, role: 'viewer' }];
    const teams = [{ id: 5n, workspaceId: 1n, name: 'Platform' }];
    const up = audienceChange(1n, 2n, fs, [], teamGrants);
    expect(up).toEqual({ gains: [], loses: [], stronger: [{ key: 'team:5', from: 'viewer', to: 'manager' }], weaker: [] });
    expect(changeLines(up, [], teams, 'Acme')).toEqual({ gains: [], loses: [], stronger: ['Platform team (view → manage)'], weaker: [] });
    expect(changeLines(audienceChange(2n, 1n, fs, [], teamGrants), [], teams, 'Acme').weaker).toEqual(['Platform team (manage → view)']);
    expect(audienceChange(1n, 3n, fs, [], teamGrants)).toEqual({ gains: [], loses: [], stronger: [], weaker: [] });
  });
  it('compares a moved folder by the chain above it, its own grants moving with it', () => {
    const fs = [folder(1n, 0n, 'Shared', 'viewer'), folder(2n, 1n, 'Moved', 'editor'), folder(3n, 0n, 'Quiet')];
    expect(audienceChange(2n, 3n, fs, [], [], true)).toEqual({ gains: [], loses: ['everyone'], stronger: [], weaker: [] });
    expect(audienceChange(2n, 0n, fs, [], [], true).loses).toEqual(['everyone']);
    // its parent is hidden: that folder above may lose access
    expect(audienceChange(2n, 3n, fs.slice(1), [], [], true).loses).toEqual(['above']);
  });
  it('offers a folder every folder it may move into: never itself, its subtree, or past five levels', () => {
    const f = (id: bigint, parentId: bigint, role = 'manager') => ({ ...folder(id, parentId, `f${id}`), role });
    // 1 > 2 > 3 > 4 is four deep; 5 holds 6 (two deep); 7 is viewer only
    const fs = [f(1n, 0n), f(2n, 1n), f(3n, 2n), f(4n, 3n), f(5n, 0n), f(6n, 5n), f(7n, 0n, 'viewer'), f(8n, 0n, 'editor')];
    expect(moveTargets(fs, true)).toEqual([0n, 1n, 2n, 3n, 4n, 5n, 6n, 8n]);
    expect(moveTargets(fs, false)).toEqual([1n, 2n, 3n, 4n, 5n, 6n, 8n]);
    // 5's subtree is two deep: into 3 (depth 3) makes five, into 4 (depth 4) six
    expect(moveTargets(fs, true, 5n)).toEqual([0n, 1n, 2n, 3n, 8n]);
    // 2's subtree is three deep; its current parent 1 stays on the list (the dialog leaves it out)
    expect(moveTargets(fs, false, 2n)).toEqual([1n, 5n, 6n, 8n]);
  });
  it('finds the strongest role a folder chain gives everyone, named by the nearest folder giving it', () => {
    const fs = [folder(1n, 0n, 'Payments', 'editor'), folder(2n, 1n, 'Checkout', 'viewer'), folder(3n, 2n, 'Refunds', 'editor')];
    expect(everyoneThrough(fs.slice(0, 2))).toEqual({ role: 'editor', folder: fs[0] });
    expect(everyoneThrough(fs)).toEqual({ role: 'editor', folder: fs[2] });
    expect(everyoneThrough([folder(4n, 0n, 'Quiet')])).toBeUndefined();
    expect(RANK.manager).toBeGreaterThan(RANK.editor);
  });
  it('attachFolders does nothing when the server has no folder views', () => {
    expect(() => attachFolders({ db: {} } as never, () => false)).not.toThrow();
    expect(get(myFolders)).toEqual([]);
  });
  it('counts the boards in a folder and every folder below it', () => {
    const fs = [folder(1n, 0n, 'pay'), folder(2n, 1n, 'checkout'), folder(3n, 0n, 'other')];
    const boards = [1n, 2n, 3n, 4n].map(boardId => myBoard({ boardId }));
    const counts = folderCounts(boards, new Map([[1n, 1n], [2n, 2n], [3n, 2n], [4n, 9n]]), new Set([1n, 2n, 3n]), fs);
    expect([counts.get(1n), counts.get(2n), counts.get(3n) ?? 0]).toEqual([3, 2, 0]);
  });
  it('puts a branch on its base tile when the base is listed, and keeps it a tile otherwise', () => {
    const boards = [1n, 2n, 3n].map(boardId => myBoard({ boardId }));
    const v = (boardId: bigint, baseBoardId: bigint, status: string) => ({ boardId, historyId: 0n, index: 0, assertionMode: 'intent', baseBoardId, ref: '', sha: '', status });
    const versions = new Map([[2n, v(2n, 1n, 'draft')], [3n, v(3n, 8n, 'in review')]]);
    const { tiles, branches } = withBranches(boards, versions);
    expect(tiles.map(b => b.boardId)).toEqual([1n, 3n]);
    expect(branches.get(1n)?.map(l => [l.board.boardId, l.status])).toEqual([[2n, 'draft']]);
  });
  it('turns audience keys into names', () => {
    const alice = Identity.fromString('aa'.repeat(32)), bob = Identity.fromString('bb'.repeat(32));
    const members = [{ id: 1n, workspaceId: 1n, member: alice, role: 'member', name: 'Alice' }, { id: 2n, workspaceId: 1n, member: bob, role: 'member', name: '' }];
    const teams = [{ id: 5n, workspaceId: 1n, name: 'Platform' }];
    expect(audienceNames(['everyone', `member:${alice.toHexString()}`, `member:${bob.toHexString()}`, 'team:5'], members, teams, 'Acme'))
      .toEqual(['everyone in Acme', 'Alice', `Member ${bob.toHexString().slice(-8)}`, 'Platform team']);
    expect(audienceNames(['above', 'team:6'], members, teams, 'Acme')).toEqual(['anyone with access to a folder above', 'team 6']);
  });
  it('lets a full member add at the top level and a folder editor inside it', () => {
    const f = (role: string) => ({ ...folder(1n, 0n, 'x'), role });
    expect([canAddTo(undefined, 'member'), canAddTo(undefined, 'guest'), canAddTo(undefined, '')]).toEqual([true, false, false]);
    expect(['manager', 'editor', 'viewer', ''].map(r => canAddTo(f(r), 'member'))).toEqual([true, true, false, false]);
    expect(canAddTo(f('editor'), 'guest')).toBe(false);
  });
  it('sums up what a folder chain grants, strongest role per audience, naming the nearest folder that grants', () => {
    const alice = Identity.fromString('aa'.repeat(32)), bob = Identity.fromString('bb'.repeat(32)), carol = Identity.fromString('cc'.repeat(32));
    const fs = [folder(1n, 0n, 'Payments'), folder(2n, 1n, 'Checkout'), folder(3n, 2n, 'Refunds'), folder(4n, 0n, 'Quiet')];
    const grants = [{ id: 1n, folderId: 1n, member: alice, role: 'viewer' }, { id: 2n, folderId: 1n, member: bob, role: 'viewer' }, { id: 3n, folderId: 2n, member: alice, role: 'editor' }, { id: 4n, folderId: 2n, member: carol, role: 'editor' }];
    const teamGrants = [{ id: 1n, folderId: 1n, teamId: 5n, role: 'editor' }, { id: 2n, folderId: 2n, teamId: 5n, role: 'viewer' }, { id: 3n, folderId: 1n, teamId: 6n, role: 'manager' }];
    const teams = [{ id: 5n, workspaceId: 1n, name: 'Platform' }];
    expect(sharedThrough(fs, 1n, grants.slice(0, 2), teamGrants.slice(0, 1), teams, 'Acme')).toEqual({ folder: fs[0], text: 'Platform team can edit · 2 people can view' });
    // Refunds carries nothing: Checkout is the nearest folder that grants; alice counts once, at her strongest
    expect(sharedThrough(fs, 3n, grants, teamGrants, teams, 'Acme')).toEqual({ folder: fs[1], text: 'Platform team can edit · team 6 can manage · 2 people can edit · 1 person can view' });
    expect(sharedThrough([folder(1n, 0n, 'Payments', 'viewer'), folder(2n, 1n, 'Checkout', 'editor')], 2n, [], [], teams, 'Acme')).toEqual({ folder: expect.objectContaining({ id: 2n }), text: 'everyone in Acme can edit' });
    expect(sharedThrough(fs, 4n, grants, teamGrants, teams, 'Acme')).toBeNull();
    expect(sharedThrough(fs, 0n, grants, teamGrants, teams, 'Acme')).toBeNull();
    // an owner's or admin's grant (the creator's, say) shares nothing they do not already manage
    const owner = [{ id: 1n, workspaceId: 1n, member: alice, role: 'owner', name: 'Alice' }, { id: 2n, workspaceId: 1n, member: bob, role: 'admin', name: 'Bob' }];
    expect(sharedThrough(fs, 1n, grants.slice(0, 2), [], teams, 'Acme', owner)).toBeNull();
    expect(sharedThrough(fs, 2n, grants, [], teams, 'Acme', owner)).toEqual({ folder: fs[1], text: '1 person can edit' });
  });
  it('says when a folder above, hidden from this person, may share it too', () => {
    // Payments (id 1) is not visible: only Checkout and Refunds are
    const fs = [folder(2n, 1n, 'Checkout'), folder(3n, 2n, 'Refunds')];
    const bob = Identity.fromString('bb'.repeat(32));
    const grants = [{ id: 1n, folderId: 2n, member: bob, role: 'viewer' }];
    const withGrant = sharedThrough(fs, 3n, grants, [], [], 'Acme');
    expect(withGrant).toEqual({ folder: fs[0], text: '1 person can view · and anyone with access to a folder above' });
    expect(shareLine(withGrant!, 'folder')).toBe('Shared through Checkout: 1 person can view · and anyone with access to a folder above');
    expect(shareLine(withGrant!, 'board')).toBe('Also shared through folder Checkout: 1 person can view · and anyone with access to a folder above');
    const bare = sharedThrough(fs, 3n, [], [], [], 'Acme');
    expect(bare).toEqual({ folder: undefined, text: '' });
    expect(shareLine(bare!, 'folder')).toBe('Shared through a folder above');
    expect(shareLine(bare!, 'board')).toBe('Also shared through a folder above');
  });
  it('gives each audience the strongest role inherited from the folders above, named by the nearest folder granting it', () => {
    const alice = Identity.fromString('aa'.repeat(32)), bob = Identity.fromString('bb'.repeat(32));
    const fs = [folder(1n, 0n, 'Payments', 'viewer'), folder(2n, 1n, 'Checkout'), folder(3n, 2n, 'Refunds', 'editor')];
    const grants = [{ id: 1n, folderId: 1n, member: alice, role: 'editor' }, { id: 2n, folderId: 2n, member: alice, role: 'viewer' }, { id: 3n, folderId: 2n, member: bob, role: 'viewer' }, { id: 4n, folderId: 3n, member: bob, role: 'manager' }];
    const teamGrants = [{ id: 1n, folderId: 1n, teamId: 5n, role: 'viewer' }, { id: 2n, folderId: 2n, teamId: 5n, role: 'viewer' }];
    const got = inheritedRoles(fs, 3n, grants, teamGrants);
    // Refunds' own grants are not inherited
    expect(got.everyone).toEqual({ role: 'viewer', folder: fs[0] });
    expect(got.people.get(alice.toHexString())).toEqual({ role: 'editor', folder: fs[0] });
    expect(got.people.get(bob.toHexString())).toEqual({ role: 'viewer', folder: fs[1] });
    expect(got.teams.get('5')).toEqual({ role: 'viewer', folder: fs[1] });
    const top = inheritedRoles(fs, 1n, grants, teamGrants);
    expect([top.everyone, top.people.size, top.teams.size]).toEqual([undefined, 0, 0]);
  });
  it('counts tiles: a branch folded onto its listed base is not a board of its own', () => {
    const boards = [1n, 2n, 3n].map(boardId => myBoard({ boardId }));
    const v = (boardId: bigint, baseBoardId: bigint) => ({ boardId, historyId: 0n, index: 0, assertionMode: 'intent', baseBoardId, ref: '', sha: '', status: 'draft' });
    expect(tilesOf(boards, new Map([[2n, v(2n, 1n)], [3n, v(3n, 9n)]])).map(b => b.boardId)).toEqual([1n, 3n]);
  });
});
