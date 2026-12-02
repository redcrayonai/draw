import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import TagPill from './TagPill.svelte';

describe('TagPill', () => {
  it('shows the name without # and the count', () => {
    render(TagPill, { props: { tag: '#pci', count: 3 } });
    expect(screen.getByText('pci')).toBeInTheDocument();
    expect(screen.queryByText('#pci')).toBeNull();
    expect(screen.getByText('3')).toBeInTheDocument();
  });
  it('is a plain label without onclick', () => {
    render(TagPill, { props: { tag: 'pci' } });
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('is a pressed button with onclick', async () => {
    const onclick = vi.fn();
    render(TagPill, { props: { tag: 'pci', active: true, onclick } });
    const b = screen.getByRole('button', { name: /pci/ });
    expect(b).toHaveAttribute('aria-pressed', 'true');
    await fireEvent.click(b);
    expect(onclick).toHaveBeenCalledOnce();
  });
  it('names a long tag in full in its title', () => {
    render(TagPill, { props: { tag: 'a-very-long-tag-name-that-overflows' } });
    expect(screen.getByTitle('a-very-long-tag-name-that-overflows')).toBeInTheDocument();
  });
});
