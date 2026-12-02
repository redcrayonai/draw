import { describe, it, expect } from 'vitest';
import { render, screen, within } from '@testing-library/svelte';
import { folderTree } from '$lib/folders';
import FolderTree from './FolderTree.svelte';

const folder = (id: bigint, parentId: bigint, name: string) => ({ id, workspaceId: 1n, parentId, name, defaultRole: 'none', role: 'editor' });

describe('FolderTree', () => {
  it('renders nested rows with counts and marks the current one', () => {
    const nodes = folderTree([folder(1n, 0n, 'Payments'), folder(2n, 1n, 'Checkout'), folder(3n, 0n, 'Platform')], 1n);
    render(FolderTree, { props: { nodes, current: '2', counts: new Map([[1n, 7], [2n, 4]]), href: (id: bigint) => `/dashboard?workspace=1&folder=${id}` } });
    const payments = screen.getByRole('link', { name: 'Payments 7' });
    expect(payments).toHaveAttribute('href', '/dashboard?workspace=1&folder=1');
    expect(payments).not.toHaveAttribute('aria-current');
    const checkout = within(payments.closest('li')!).getByRole('link', { name: 'Checkout 4' });
    expect(checkout).toHaveAttribute('aria-current', 'page');
    expect(checkout.style.paddingLeft).toBe('46px');
    expect(screen.getByRole('link', { name: 'Platform 0' })).toBeInTheDocument();
  });
});
