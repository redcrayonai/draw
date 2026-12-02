import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { Timestamp } from 'spacetimedb';
vi.mock('$lib/config', () => ({ config: { spacetimeDb: 'redcrayon-test' } }));
const h = vi.hoisted(() => ({ moveFolder: vi.fn(async (_: unknown) => {}) }));
vi.mock('$lib/stdb', () => ({ getConn: () => ({ reducers: h }) }));
import { myFolders, resetFolders } from '$lib/folders';
import FolderHeader from './FolderHeader.svelte';

const folder = (id: bigint, parentId: bigint, name: string) => ({ id, workspaceId: 4n, parentId, name, defaultRole: 'none', role: 'manager' });
const payments = folder(1n, 0n, 'Payments'), checkout = folder(2n, 1n, 'Checkout');
const props = (path: ReturnType<typeof folder>[]) => ({
  workspace: { id: 4n, name: 'Acme', personal: false, role: 'owner', createdAt: new Timestamp(1n) }, path, count: '1 board',
  tools: createRawSnippet(() => ({ render: () => '<span></span>' })), canBoard: true, canFolder: true,
  onnewboard: vi.fn(), oncreatefolder: vi.fn(), onrename: vi.fn(), ondelete: vi.fn(), ontags: vi.fn(),
});

describe('FolderHeader', () => {
  it('puts the full path on a row of its own above the count and the tools', () => {
    const { container } = render(FolderHeader, { props: props([payments, checkout]) });
    const h1 = screen.getByRole('heading', { level: 1 });
    expect(h1).toHaveTextContent('Acme / Payments / Checkout');
    expect(h1.closest('.bar')).toBeNull();
    expect(container.querySelector('.bar')).toHaveTextContent('1 board');
  });

  it('closes the share dialog when the page moves to another folder', async () => {
    const { rerender } = render(FolderHeader, { props: props([payments, checkout]) });
    await fireEvent.click(screen.getAllByRole('button', { name: 'share folder' })[0]);
    expect(screen.getByRole('dialog', { name: 'Share Checkout' })).toBeInTheDocument();
    await rerender(props([payments]));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('lets a folder manager move the folder: never into itself, nor where it is, nor a folder they only view', async () => {
    myFolders.set([payments, checkout, folder(3n, 0n, 'Platform'), { ...folder(4n, 0n, 'Read only'), role: 'viewer' }, folder(5n, 2n, 'Inside')]);
    render(FolderHeader, { props: props([payments, checkout]) });
    await fireEvent.click(screen.getByRole('button', { name: 'folder actions' }));
    await fireEvent.click(screen.getByRole('button', { name: 'move folder' }));
    const dialog = screen.getByRole('form', { name: 'Move Checkout to a folder' });
    expect([...dialog.querySelectorAll('label')].map(l => l.textContent!.trim())).toEqual(['Workspace root', 'Platform']);
    await fireEvent.click(screen.getByRole('radio', { name: 'Platform' }));
    await fireEvent.click(screen.getByRole('button', { name: 'move' }));
    expect(h.moveFolder).toHaveBeenCalledWith({ folderId: 2n, parentId: 3n });
    await vi.waitFor(() => expect(screen.queryByRole('form', { name: 'Move Checkout to a folder' })).toBeNull());
    resetFolders();
  });

  it('offers no move to a folder editor', async () => {
    const editor = { ...checkout, role: 'editor' };
    render(FolderHeader, { props: { ...props([payments, editor]), workspace: { ...props([]).workspace, role: 'member' } } });
    await fireEvent.click(screen.getByRole('button', { name: 'folder actions' }));
    expect(screen.getByRole('button', { name: 'rename' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'move folder' })).toBeNull();
  });

  it('says a deleted folder\'s boards go to the folder above when that folder is hidden', async () => {
    const { unmount } = render(FolderHeader, { props: props([checkout]) });
    await fireEvent.click(screen.getByRole('button', { name: 'folder actions' }));
    await fireEvent.click(screen.getByRole('button', { name: 'delete' }));
    expect(screen.getByText(/move up to the folder above\./)).toBeInTheDocument();
    unmount();
    render(FolderHeader, { props: props([payments]) });
    await fireEvent.click(screen.getByRole('button', { name: 'folder actions' }));
    await fireEvent.click(screen.getByRole('button', { name: 'delete' }));
    expect(screen.getByText(/move up to the top level of Acme\./)).toBeInTheDocument();
  });
});
