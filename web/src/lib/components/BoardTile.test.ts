import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';

vi.mock('$lib/config', () => ({
  config: { spacetimeUri: 'ws://127.0.0.1:3100', spacetimeDb: 'redcrayon-test', canvasUrl: 'http://localhost:5173' },
}));

import BoardTile from './BoardTile.svelte';
import { myBoard } from '$lib/test-rows';

describe('BoardTile', () => {
  it('shows a branch with no link id yet as plain text', () => {
    const branch = myBoard({ boardId: 2n, name: 'add-3ds' });
    const { container } = render(BoardTile, { props: { board: myBoard({ boardId: 1n, name: 'base' }), branches: [{ board: branch, status: 'draft' }], onselect: vi.fn() } });
    const line = container.querySelector('.branches li')!;
    expect(line).toHaveTextContent('add-3ds · draft');
    expect(line.querySelector('a')).toBeNull();
    expect(screen.queryByRole('link', { name: 'add-3ds' })).toBeNull();
  });
});
