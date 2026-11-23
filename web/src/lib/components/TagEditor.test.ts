import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import TagEditor from './TagEditor.svelte';

describe('TagEditor', () => {
  it('adds a tag as typed', async () => {
    const onchange = vi.fn().mockResolvedValue(undefined);
    render(TagEditor, { props: { tags: ['q4'], suggestions: ['pci'], onchange } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    await fireEvent.input(screen.getByLabelText('Tag name'), { target: { value: ' PCI ' } });
    await fireEvent.submit(screen.getByRole('form', { name: 'Add tag' }));
    expect(onchange).toHaveBeenCalledWith(['q4', ' PCI ']);
  });
  it('removes a tag', async () => {
    const onchange = vi.fn().mockResolvedValue(undefined);
    render(TagEditor, { props: { tags: ['q4', 'pci'], suggestions: [], onchange } });
    await fireEvent.click(screen.getByRole('button', { name: 'Remove tag pci' }));
    expect(onchange).toHaveBeenCalledWith(['q4']);
  });
  it('shows a refusal', async () => {
    const onchange = vi.fn().mockRejectedValue(new Error('tag rule: too long'));
    render(TagEditor, { props: { tags: [], suggestions: [], onchange } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    await fireEvent.input(screen.getByLabelText('Tag name'), { target: { value: 'x' } });
    await fireEvent.submit(screen.getByRole('form', { name: 'Add tag' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('tag rule: too long');
  });
  it('cannot edit when disabled', () => {
    render(TagEditor, { props: { tags: ['q4'], suggestions: [], disabled: true, onchange: vi.fn() } });
    expect(screen.queryByRole('button', { name: 'Add tag' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove tag q4' })).toBeNull();
  });
});
