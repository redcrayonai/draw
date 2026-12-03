import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import { Timestamp } from 'spacetimedb';
import { myWorkspaces, workspaceState, resetWorkspaces } from '$lib/workspaces';
import { pluginCatalog, workspacePlugins } from '$lib/plugins';
import PanelProbe from './PanelProbe.svelte';
vi.mock('$app/state', () => ({ page: { url: new URL('http://localhost/workspaces/plugins?workspace=2') } }));
vi.mock('$lib/stdb', async () => {
  const { writable } = await import('svelte/store');
  return { stdbState: writable({ status: 'live' }), identityHex: writable('aa'.repeat(32)), myBoards: writable([]), getConn: () => ({ reducers: {} }) };
});
vi.mock('$lib/plugin-mounts', async () => {
  const probe = (await import('./PanelProbe.svelte')).default;
  return { WEB_PARTS: [{ id: 'demo', web: { WorkspacePanel: probe } }, { id: 'plain', web: {} }] };
});
import Page from './+page.svelte';
const catalog = (available: boolean) => [
  { id: 'demo', name: 'Demo', description: 'd', available },
  { id: 'plain', name: 'Plain', description: 'p', available: true },
];
function setup(role: string, on: boolean, available = true) {
  myWorkspaces.set([{ id: 2n, name: 'Acme', personal: false, role, createdAt: new Timestamp(1n) }] as never);
  pluginCatalog.set(catalog(available) as never);
  workspacePlugins.set(on ? [{ workspaceId: 2n, plugin: 'demo', enabled: true }] as never : []);
}
beforeEach(() => { resetWorkspaces(); workspaceState.set('live'); void PanelProbe; });
describe('plugins page workspace panel', () => {
  it('mounts the panel when the plugin is on, with canManage for admins', () => {
    setup('admin', true);
    render(Page);
    expect(screen.getByText('panel-2 manage-true disabled-false')).toBeInTheDocument();
  });
  it('gives a plain member canManage false', () => {
    setup('member', true);
    render(Page);
    expect(screen.getByText('panel-2 manage-false disabled-false')).toBeInTheDocument();
  });
  it('omits the panel when the plugin is off or unavailable', () => {
    setup('owner', false);
    const { unmount } = render(Page);
    expect(screen.queryByText(/panel-2/)).toBeNull();
    unmount();
    setup('owner', true, false);
    render(Page);
    expect(screen.queryByText(/panel-2/)).toBeNull();
  });
});
