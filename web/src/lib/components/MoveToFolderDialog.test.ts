import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import MoveToFolderDialog from './MoveToFolderDialog.svelte';

const folder = (id: bigint, parentId: bigint, name: string, role: string) => ({ id, workspaceId: 1n, parentId, name, defaultRole: 'none', role });
const folders = [folder(1n, 0n, 'Payments', 'manager'), folder(2n, 1n, 'Checkout', 'editor'), folder(3n, 0n, 'Platform', 'viewer'), folder(4n, 0n, 'Seen', '')];
const subject = { kind: 'board' as const, id: 9n, name: 'checkout-flow' };
const none = { gains: [], loses: [], stronger: [], weaker: [] };
const options = () => screen.getAllByRole('radio').map(r => r.closest('label')!.textContent!.trim());

describe('MoveToFolderDialog', () => {
  it('offers only folders the person can add to, plus the workspace root', () => {
    render(MoveToFolderDialog, { props: { subject, folders, current: 2n, change: () => none, onmove: vi.fn(), onclose: vi.fn() } });
    expect(options()).toEqual(['Workspace root', 'Payments']);
  });

  it('shows who gains, loses, and gets a stronger or weaker role before the move button is enabled', async () => {
    const change = vi.fn((to: bigint) => (to === 1n ? { gains: ['anyone with access to a folder above'], loses: ['Alice'], stronger: ['Platform team (view → manage)'], weaker: ['Bob (edit → view)'] } : none));
    const onmove = vi.fn().mockResolvedValue(undefined);
    const onclose = vi.fn();
    render(MoveToFolderDialog, { props: { subject, folders, current: 0n, change, onmove, onclose } });
    const move = screen.getByRole('button', { name: 'move' });
    expect(move).toBeDisabled();
    expect(screen.queryByText(/Gains access/)).toBeNull();
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments / Checkout' }));
    expect(screen.getByText('No change in who can open this board')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments' }));
    expect(screen.getByText('Gains access: anyone with access to a folder above')).toBeInTheDocument();
    expect(screen.getByText('Loses access: Alice')).toBeInTheDocument();
    expect(screen.getByText('Stronger access: Platform team (view → manage)')).toBeInTheDocument();
    expect(screen.getByText('Weaker access: Bob (edit → view)')).toBeInTheDocument();
    expect(screen.queryByText(/No change/)).toBeNull();
    expect(move).toBeEnabled();
    await fireEvent.click(move);
    expect(onmove).toHaveBeenCalledWith(1n);
    await vi.waitFor(() => expect(onclose).toHaveBeenCalled());
  });

  it('never says no change when only a role changes', async () => {
    render(MoveToFolderDialog, { props: { subject, folders, current: 0n, change: () => ({ ...none, stronger: ['Platform team (view → manage)'] }), onmove: vi.fn(), onclose: vi.fn() } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments' }));
    expect(screen.getByText('Stronger access: Platform team (view → manage)')).toBeInTheDocument();
    expect(screen.queryByText(/No change/)).toBeNull();
  });

  it('says a snapshot moves with its whole history and branches', () => {
    render(MoveToFolderDialog, { props: { subject, folders, current: 0n, history: true, change: () => none, onmove: vi.fn(), onclose: vi.fn() } });
    expect(screen.getByText(/the whole history and its branches move with it/)).toBeInTheDocument();
  });

  it('moves a folder: never into itself or a folder inside it', async () => {
    const onmove = vi.fn().mockResolvedValue(undefined);
    render(MoveToFolderDialog, { props: { subject: { kind: 'folder', id: 1n, name: 'Payments' }, folders, current: 0n, change: () => none, onmove, onclose: vi.fn() } });
    expect(screen.getByRole('form', { name: 'Move Payments to a folder' })).toBeInTheDocument();
    expect(screen.getByText('There is no folder you can move this folder to.')).toBeInTheDocument();
  });

  it('shows a refusal and closes on Escape', async () => {
    const onclose = vi.fn();
    render(MoveToFolderDialog, { props: { subject, folders, current: 0n, change: () => none, onmove: vi.fn().mockRejectedValue(new Error('folder rule: only a board manager can move it')), onclose } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments' }));
    await fireEvent.click(screen.getByRole('button', { name: 'move' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('folder rule: only a board manager can move it');
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(screen.getByRole('radio', { name: 'Payments' }), { key: 'Escape' });
    expect(onclose).toHaveBeenCalled();
  });
});
