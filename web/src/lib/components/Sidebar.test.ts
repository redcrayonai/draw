import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/svelte';
import { Timestamp } from 'spacetimedb';
import { myWorkspaces, boardPermissions, resetWorkspaces } from '$lib/workspaces';
import { myBoard } from '$lib/test-rows';
import { myFolders, boardFolders, boardTags, resetFolders } from '$lib/folders';
vi.mock('$lib/stdb', async () => {
  const { writable } = await import('svelte/store');
  return { myBoards: writable([]), architectureVersions: writable([]) };
});
import * as stdb from '$lib/stdb';
import type { Writable } from 'svelte/store';
import type { MyBoard } from '$lib/boards';
import Sidebar from './Sidebar.svelte';

const boards = stdb.myBoards as unknown as Writable<MyBoard[]>;
const versions = (stdb as unknown as { architectureVersions: Writable<unknown[]> }).architectureVersions;
const ws = (id: bigint, name: string, role = 'owner', personal = false) => ({ id, name, personal, role, createdAt: new Timestamp(1n) });

beforeEach(() => {
  resetWorkspaces();
  resetFolders();
  versions.set([]);
  boards.set([myBoard({ boardId: 1n }), myBoard({ boardId: 2n }), myBoard({ boardId: 3n })]);
  myWorkspaces.set([ws(1n, 'Personal', 'owner', true), ws(2n, 'Acme'), ws(3n, 'Client', 'guest')]);
  boardPermissions.set(new Map([[2n, { boardId: 2n, workspaceId: 2n, role: 'editor', defaultRole: 'none', canEdit: true, canManage: false }]]));
});

describe('Sidebar', () => {
  it('fires the theme toggle and names its action by scheme', async () => {
    const ontoggle = vi.fn();
    render(Sidebar, { props: { theme: 'nord', ontoggle } });
    await fireEvent.click(screen.getByRole('button', { name: 'Switch to light theme' }));
    expect(ontoggle).toHaveBeenCalled();
  });

  it('shows the account chip, or a sign-in button once the session has loaded signed out', async () => {
    const { unmount } = render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, account: 'maya.k' } });
    expect(screen.getByTestId('account-chip')).toHaveTextContent('maya.k');
    unmount();
    const onsignin = vi.fn();
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, canSignIn: true, loading: true, onsignin } });
    expect(screen.queryByRole('button', { name: /sign in/i })).toBeNull();
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, canSignIn: true, onsignin } });
    await fireEvent.click(screen.getByRole('button', { name: 'sign in' }));
    expect(onsignin).toHaveBeenCalled();
  });

  it('marks all boards current and counts boards per workspace', async () => {
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard' } });
    expect(screen.getByRole('link', { name: /All boards/ })).toHaveAttribute('aria-current', 'page');
    expect(screen.getByRole('link', { name: /Outside workspaces 2/ })).toHaveAttribute('href', '/dashboard?workspace=0');
    await fireEvent.click(screen.getByRole('button', { name: /Acme/ }));
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: /^All boards 1$/ })).toHaveAttribute('href', '/dashboard?workspace=2');
  });

  it('opens the shown workspace with its settings on a settings page, per role', async () => {
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/workspaces/members', workspace: '2' } });
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('button', { name: /Acme/ })).toHaveAttribute('aria-expanded', 'true');
    expect(within(nav).getByRole('link', { name: 'Members & access' })).toHaveAttribute('aria-current', 'page');
    expect(within(nav).getByRole('link', { name: 'Service accounts & keys' })).toHaveAttribute('href', '/workspaces/keys?workspace=2');
    expect(within(nav).getByRole('button', { name: /Personal/ })).toHaveAttribute('aria-expanded', 'false');
    await fireEvent.click(within(nav).getByRole('button', { name: /Client/ }));
    const settings = within(nav).getAllByRole('button', { name: 'Settings' });
    await fireEvent.click(settings[settings.length - 1]);
    expect(within(nav).getAllByRole('link', { name: 'Members & access' })).toHaveLength(2);
    expect(within(nav).getAllByRole('link', { name: 'Service accounts & keys' })).toHaveLength(1);
    expect(within(nav).getByRole('link', { name: 'New workspace' })).toHaveAttribute('href', '/workspaces/new');
  });

  it('offers a personal workspace its service accounts, not members', () => {
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/workspaces/keys', workspace: '1' } });
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: 'Service accounts & keys' })).toHaveAttribute('href', '/workspaces/keys?workspace=1');
    expect(within(nav).queryByRole('link', { name: 'Members & access' })).toBeNull();
  });

  it('shows the folder tree of the open workspace under All boards, marking the folder the page shows', () => {
    myFolders.set([
      { id: 5n, workspaceId: 2n, parentId: 0n, name: 'Payments', defaultRole: 'none', role: 'editor' },
      { id: 6n, workspaceId: 2n, parentId: 5n, name: 'Checkout', defaultRole: 'none', role: 'editor' },
    ]);
    boardFolders.set(new Map([[2n, 6n]]));
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard', workspace: '2', folder: '6' } });
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: /^All boards 1$/ })).not.toHaveAttribute('aria-current');
    expect(within(nav).getByRole('link', { name: 'Payments 1' })).toHaveAttribute('href', '/dashboard?workspace=2&folder=5');
    expect(within(nav).getByRole('link', { name: 'Checkout 1' })).toHaveAttribute('aria-current', 'page');
  });

  it('counts tiles: a branch folded onto its base counts in no total', () => {
    myFolders.set([{ id: 5n, workspaceId: 2n, parentId: 0n, name: 'Payments', defaultRole: 'none', role: 'editor' }]);
    boardPermissions.set(new Map([2n, 3n].map(id => [id, { boardId: id, workspaceId: 2n, role: 'editor', defaultRole: 'none', canEdit: true, canManage: false }])));
    // the module files a branch where its base is
    boardFolders.set(new Map([[2n, 5n], [3n, 5n]]));
    versions.set([{ boardId: 3n, historyId: 0n, index: 0, assertionMode: 'intent', baseBoardId: 2n, ref: '', sha: '', status: 'draft' }]);
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard', workspace: '2' } });
    expect(screen.getByRole('navigation', { name: 'Boards' })).toHaveTextContent(/All boards\s*2/);
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: /^All boards 1$/ })).toBeInTheDocument();
    expect(within(nav).getByRole('link', { name: 'Payments 1' })).toBeInTheDocument();
  });

  it('lists the tags in use, each linking to the boards that carry it', () => {
    boardTags.set(new Map([[1n, ['pci']], [2n, ['pci', 'q4 plan']]]));
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard' } });
    const tags = screen.getByRole('navigation', { name: 'Tags' });
    expect(within(tags).getByRole('link', { name: /pci\s*2/ })).toHaveAttribute('href', '/dashboard?tag=pci');
    expect(within(tags).getByRole('link', { name: /q4 plan\s*1/ })).toHaveAttribute('href', '/dashboard?tag=q4%20plan');
  });

  it('shows no tags group when no board is tagged', () => {
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard' } });
    expect(screen.queryByRole('navigation', { name: 'Tags' })).toBeNull();
  });

  it('marks a folder only within the workspace the page shows', () => {
    myFolders.set([{ id: 7n, workspaceId: 1n, parentId: 0n, name: 'Elsewhere', defaultRole: 'none', role: 'editor' }]);
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard', workspace: '2', folder: '7' } });
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: /^All boards 1$/ })).toHaveAttribute('aria-current', 'page');
  });

  it('renders no empty row for a workspace without folders', () => {
    render(Sidebar, { props: { theme: 'dark', ontoggle: () => {}, path: '/dashboard', workspace: '2' } });
    const nav = screen.getByRole('navigation', { name: 'Workspaces' });
    expect(within(nav).getByRole('link', { name: /^All boards 1$/ }).closest('ul')!.children).toHaveLength(2);
  });
});
