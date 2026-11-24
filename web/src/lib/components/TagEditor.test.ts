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
  it('labels the remove action in words and leaves the length limit to the module', async () => {
    render(TagEditor, { props: { tags: ['q4'], suggestions: [], onchange: vi.fn() } });
    expect(screen.getByRole('button', { name: 'Remove tag q4' })).toHaveTextContent('remove');
    await fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    expect(screen.getByLabelText('Tag name')).not.toHaveAttribute('maxlength');
  });
  it('gives each editor its own suggestion list', async () => {
    const { container } = render(TagEditor, { props: { tags: [], suggestions: ['a'], onchange: vi.fn() } });
    render(TagEditor, { props: { tags: [], suggestions: ['b'], onchange: vi.fn() } });
    for (const b of screen.getAllByRole('button', { name: 'Add tag' })) await fireEvent.click(b);
    const [one, two] = screen.getAllByLabelText('Tag name');
    expect(one.getAttribute('list')).not.toBe(two.getAttribute('list'));
    expect(container.ownerDocument.getElementById(one.getAttribute('list')!)?.querySelector('option')?.value).toBe('a');
  });
});
