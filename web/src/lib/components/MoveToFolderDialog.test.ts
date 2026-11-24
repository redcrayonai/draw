import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { myBoard } from '$lib/test-rows';
import MoveToFolderDialog from './MoveToFolderDialog.svelte';

const folder = (id: bigint, parentId: bigint, name: string, role: string) => ({ id, workspaceId: 1n, parentId, name, defaultRole: 'none', role });
const folders = [folder(1n, 0n, 'Payments', 'manager'), folder(2n, 1n, 'Checkout', 'editor'), folder(3n, 0n, 'Platform', 'viewer'), folder(4n, 0n, 'Seen', '')];
const board = myBoard({ boardId: 9n, name: 'checkout-flow' });

describe('MoveToFolderDialog', () => {
  it('offers only folders the person can add to, plus the workspace root', () => {
    render(MoveToFolderDialog, { props: { board, folders, current: 2n, change: () => ({ gains: [], loses: [] }), onmove: vi.fn(), onclose: vi.fn() } });
    const options = screen.getAllByRole('radio').map(r => r.closest('label')!.textContent!.trim());
    expect(options).toEqual(['Workspace root', 'Payments']);
  });

  it('shows who gains and loses access before the move button is enabled', async () => {
    const change = vi.fn((to: bigint) => (to === 1n ? { gains: ['Platform team'], loses: ['Alice'] } : { gains: [], loses: [] }));
    const onmove = vi.fn().mockResolvedValue(undefined);
    const onclose = vi.fn();
    render(MoveToFolderDialog, { props: { board, folders, current: 0n, change, onmove, onclose } });
    const move = screen.getByRole('button', { name: 'move' });
    expect(move).toBeDisabled();
    expect(screen.queryByText(/Gains access/)).toBeNull();
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments / Checkout' }));
    expect(screen.getByText('No change in who can open this board')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments' }));
    expect(screen.getByText('Gains access: Platform team')).toBeInTheDocument();
    expect(screen.getByText('Loses access: Alice')).toBeInTheDocument();
    expect(move).toBeEnabled();
    await fireEvent.click(move);
    expect(onmove).toHaveBeenCalledWith(1n);
    await vi.waitFor(() => expect(onclose).toHaveBeenCalled());
  });

  it('shows a refusal and closes on Escape', async () => {
    const onclose = vi.fn();
    render(MoveToFolderDialog, { props: { board, folders, current: 0n, change: () => ({ gains: [], loses: [] }), onmove: vi.fn().mockRejectedValue(new Error('folder rule: only a board manager can move it')), onclose } });
    await fireEvent.click(screen.getByRole('radio', { name: 'Payments' }));
    await fireEvent.click(screen.getByRole('button', { name: 'move' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('folder rule: only a board manager can move it');
    expect(onclose).not.toHaveBeenCalled();
    await fireEvent.keyDown(screen.getByRole('radio', { name: 'Payments' }), { key: 'Escape' });
    expect(onclose).toHaveBeenCalled();
  });
});
