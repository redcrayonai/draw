import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { createRawSnippet } from 'svelte';
import { Timestamp } from 'spacetimedb';
vi.mock('$lib/config', () => ({ config: { spacetimeDb: 'redcrayon-test' } }));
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
});
