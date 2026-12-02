import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { Identity, Timestamp } from 'spacetimedb';
import { resetWorkspaces, myWorkspaces, workspaceMembers, workspaceTeams } from '$lib/workspaces';
import { resetFolders, folderGrants, folderTeamGrants } from '$lib/folders';
const h = vi.hoisted(() => ({ setFolderAccess: vi.fn(async (_: unknown) => {}), setFolderMember: vi.fn(async (_: unknown) => {}), setFolderTeam: vi.fn(async (_: unknown) => {}) }));
vi.mock('$lib/stdb', () => ({ getConn: () => ({ reducers: h }) }));
vi.mock('$lib/config', () => ({ config: { spacetimeDb: 'redcrayon-test' } }));
import FolderAccess from './FolderAccess.svelte';

const me = new Identity('aa'.repeat(32)), bob = new Identity('bb'.repeat(32)), stranger = new Identity('cc'.repeat(32));
const folder = (id: bigint, parentId: bigint, name: string, role: string, defaultRole = 'none') => ({ id, workspaceId: 4n, parentId, name, defaultRole, role });
const workspace = (personal = false, role = 'owner') => ({ id: 4n, name: 'Acme Architecture', personal, role, createdAt: new Timestamp(1n) });
let payments = folder(1n, 0n, 'Payments', 'manager');
const seed = (personal = false) => {
  myWorkspaces.set([workspace(personal)]);
  workspaceMembers.set([{ id: 1n, workspaceId: 4n, member: me, role: 'owner', name: 'Me' }, { id: 2n, workspaceId: 4n, member: bob, role: 'member', name: 'Bob' }]);
  workspaceTeams.set([{ id: 5n, workspaceId: 4n, name: 'Platform' }]);
};
const open = (role: string, onclose = vi.fn()) => {
  const checkout = folder(2n, 1n, 'Checkout', role);
  render(FolderAccess, { props: { folder: checkout, path: [payments, checkout], onclose } });
  return onclose;
};
beforeEach(() => { resetWorkspaces(); resetFolders(); vi.clearAllMocks(); payments = folder(1n, 0n, 'Payments', 'manager'); seed(); });
const options = (select: HTMLElement) => [...select.querySelectorAll('option')].map(o => o.textContent);

describe('FolderAccess', () => {
  it('lets a manager set and clear workspace, team and person access on this folder', async () => {
    open('manager');
    const everyone = screen.getByRole('combobox', { name: 'Workspace members' });
    expect(options(everyone)).toEqual(['No access from this folder', 'Everyone can view', 'Everyone can edit']);
    expect(options(screen.getByRole('combobox', { name: 'Folder role for Bob' }))).toEqual(['No access from this folder', 'viewer', 'editor', 'manager']);
    await fireEvent.change(everyone, { target: { value: 'viewer' } });
    expect(h.setFolderAccess).toHaveBeenLastCalledWith({ folderId: 2n, role: 'viewer' });
    await fireEvent.change(everyone, { target: { value: 'none' } });
    expect(h.setFolderAccess).toHaveBeenLastCalledWith({ folderId: 2n, role: 'none' });
    const team = screen.getByRole('combobox', { name: 'Folder role for team Platform' });
    await fireEvent.change(team, { target: { value: 'editor' } });
    expect(h.setFolderTeam).toHaveBeenLastCalledWith({ folderId: 2n, teamId: 5n, role: 'editor' });
    await fireEvent.change(team, { target: { value: '' } });
    expect(h.setFolderTeam).toHaveBeenLastCalledWith({ folderId: 2n, teamId: 5n, role: '' });
    const person = screen.getByRole('combobox', { name: 'Folder role for Bob' });
    await fireEvent.change(person, { target: { value: 'manager' } });
    expect(h.setFolderMember).toHaveBeenLastCalledWith({ folderId: 2n, member: bob, role: 'manager' });
    await fireEvent.change(person, { target: { value: '' } });
    expect(h.setFolderMember).toHaveBeenLastCalledWith({ folderId: 2n, member: bob, role: '' });
  });

  it('shows the current grants and keeps someone outside the visible roster manageable', () => {
    folderGrants.set([{ id: 1n, folderId: 2n, member: stranger, role: 'editor' }]);
    folderTeamGrants.set([{ id: 1n, folderId: 2n, teamId: 9n, role: 'viewer' }]);
    open('manager');
    expect(screen.getByRole('combobox', { name: `Folder role for Member ${stranger.toHexString().slice(-8)}` })).toHaveValue('editor');
    expect(screen.getByRole('combobox', { name: 'Folder role for team Team 9' })).toHaveValue('viewer');
  });

  it('shows a refusal, puts the choice back, and stays usable', async () => {
    h.setFolderTeam.mockRejectedValueOnce(new Error('folder rule: only a folder manager can change its access'));
    open('manager');
    const team = screen.getByRole('combobox', { name: 'Folder role for team Platform' });
    await fireEvent.change(team, { target: { value: 'editor' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('folder rule: only a folder manager can change its access');
    expect(team).toHaveValue('');
    expect(team).toBeEnabled();
    await fireEvent.change(team, { target: { value: 'viewer' } });
    expect(h.setFolderTeam).toHaveBeenLastCalledWith({ folderId: 2n, teamId: 5n, role: 'viewer' });
  });

  it('shows a viewer and a person with no folder role the audience, read-only', () => {
    folderGrants.set([{ id: 1n, folderId: 2n, member: bob, role: 'viewer' }]);
    folderTeamGrants.set([{ id: 1n, folderId: 2n, teamId: 5n, role: 'editor' }]);
    for (const role of ['viewer', '']) {
      const { unmount } = render(FolderAccess, { props: { folder: folder(2n, 1n, 'Checkout', role), path: [payments, folder(2n, 1n, 'Checkout', role)], onclose: vi.fn() } });
      const here = screen.getByRole('group', { name: 'Shared on Checkout' });
      expect(within(here).getByText('Team · Platform · can edit')).toBeInTheDocument();
      expect(within(here).getByText('Bob · can view')).toBeInTheDocument();
      expect(screen.queryAllByRole('combobox')).toEqual([]);
      expect(screen.getByText(/Only a manager of this folder can change/)).toBeInTheDocument();
      unmount();
    }
  });

  it('lists grants from folders above under their folder, linked and not editable', () => {
    payments = folder(1n, 0n, 'Payments', 'manager', 'viewer');
    folderTeamGrants.set([{ id: 1n, folderId: 1n, teamId: 5n, role: 'editor' }]);
    open('manager');
    const above = screen.getByRole('group', { name: 'From folder Payments' });
    expect(within(above).getByRole('link', { name: 'Payments' })).toHaveAttribute('href', '/dashboard?workspace=4&folder=1&db=redcrayon-test');
    expect(within(above).getByText('Everyone in Acme Architecture · can view')).toBeInTheDocument();
    expect(within(above).getByText('Team · Platform · can edit')).toBeInTheDocument();
    expect(within(above).queryAllByRole('combobox')).toEqual([]);
  });

  it('offers no workspace-wide or team access in a personal workspace', () => {
    seed(true);
    open('manager');
    expect(screen.queryByRole('combobox', { name: 'Workspace members' })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /team/ })).toBeNull();
    expect(screen.getByRole('combobox', { name: 'Folder role for Bob' })).toBeInTheDocument();
  });

  it('closes on Escape and on its close button', async () => {
    const onclose = open('manager');
    await fireEvent.keyDown(screen.getByRole('combobox', { name: 'Workspace members' }), { key: 'Escape' });
    expect(onclose).toHaveBeenCalledOnce();
    await fireEvent.click(screen.getByRole('button', { name: 'close' }));
    expect(onclose).toHaveBeenCalledTimes(2);
  });

  it('never suggests inherited access can be narrowed: it names it and offers only stronger roles', () => {
    payments = folder(1n, 0n, 'Payments', 'manager', 'viewer');
    folderTeamGrants.set([{ id: 1n, folderId: 1n, teamId: 5n, role: 'editor' }]);
    folderGrants.set([{ id: 1n, folderId: 1n, member: bob, role: 'viewer' }]);
    open('manager');
    const here = screen.getByRole('group', { name: 'Shared on Checkout' });
    const everyone = within(here).getByRole('combobox', { name: 'Workspace members' });
    const team = within(here).getByRole('combobox', { name: 'Folder role for team Platform' });
    const person = within(here).getByRole('combobox', { name: 'Folder role for Bob' });
    expect(options(everyone)).toEqual(['No extra access here', 'Everyone can edit']);
    expect(options(team)).toEqual(['No extra access here', 'manager']);
    expect(options(person)).toEqual(['No extra access here', 'editor', 'manager']);
    for (const select of [everyone, team, person]) expect(options(select).join('|')).not.toMatch(/Only the people|No team grant|No individual grant|No access/);
    expect(within(here).getByText('can edit through Payments')).toBeInTheDocument();
    expect(within(here).getAllByText('can view through Payments')).toHaveLength(2);
  });

  it('shows text, not a control, when the inherited role is already the strongest one', () => {
    payments = folder(1n, 0n, 'Payments', 'manager', 'editor');
    folderTeamGrants.set([{ id: 1n, folderId: 1n, teamId: 5n, role: 'manager' }]);
    open('manager');
    const here = screen.getByRole('group', { name: 'Shared on Checkout' });
    expect(within(here).queryByRole('combobox', { name: 'Workspace members' })).toBeNull();
    expect(within(here).queryByRole('combobox', { name: 'Folder role for team Platform' })).toBeNull();
    expect(within(here).getByText('can manage through Payments')).toBeInTheDocument();
    expect(within(here).getAllByText('can edit through Payments').length).toBeGreaterThan(0);
  });

  it('shows that owners and admins manage every folder instead of a role control', () => {
    open('manager');
    expect(screen.queryByRole('combobox', { name: 'Folder role for Me' })).toBeNull();
    expect(screen.getByText('manages every folder')).toBeInTheDocument();
  });

  it('lists two people with the same name and role without a clash', () => {
    const sam1 = new Identity('d1'.repeat(32)), sam2 = new Identity('d2'.repeat(32));
    workspaceMembers.update(ms => [...ms, { id: 3n, workspaceId: 4n, member: sam1, role: 'member', name: 'Sam' }, { id: 4n, workspaceId: 4n, member: sam2, role: 'member', name: 'Sam' }]);
    folderGrants.set([{ id: 1n, folderId: 2n, member: sam1, role: 'viewer' }, { id: 2n, folderId: 2n, member: sam2, role: 'viewer' }]);
    open('viewer');
    expect(screen.getAllByText('Sam · can view')).toHaveLength(2);
  });

  it('says a folder above this person cannot see may share it too', () => {
    const checkout = folder(2n, 1n, 'Checkout', 'viewer');
    render(FolderAccess, { props: { folder: checkout, path: [checkout], onclose: vi.fn() } });
    expect(screen.getByRole('group', { name: 'From a folder above' })).toHaveTextContent(/anyone with access to a folder above/i);
  });
});
