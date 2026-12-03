import { beforeEach, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { githubInstalls, githubRepos, reset } from './store';
const h = vi.hoisted(() => ({ fetch: vi.fn(), assign: vi.fn(), loc: { search: '' } }));
vi.mock('$lib/stdb', () => ({ apiToken: async () => 'user-token' }));
vi.stubGlobal('fetch', h.fetch);
vi.stubGlobal('location', { assign: h.assign, get search() { return h.loc.search; } });
import GithubPanel from './GithubPanel.svelte';

const install = (status: string, limited = false) => ({ workspaceId: 4n, account: 'acme', status, limited });
const repo = (over: Record<string, unknown> = {}) => ({ repoId: 7n, workspaceId: 4n, fullName: 'acme/api', boardId: 1n, boardSlug: 'main-api', status: 'ready', mode: 'frozen', error: '', ...over });
const panel = (props: Record<string, unknown> = {}) => render(GithubPanel, { props: { workspaceId: 4n, canManage: true, disabled: false, ...props } });

beforeEach(() => { reset(); h.fetch.mockReset(); h.assign.mockReset(); h.loc.search = ''; });

it('offers Connect GitHub with no install and goes to the install link', async () => {
  h.fetch.mockResolvedValue(Response.json({ installUrl: 'https://github.com/apps/x/installations/new?state=a' }));
  panel();
  await fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
  expect(h.fetch).toHaveBeenCalledWith('/api/plugins/github/connect', expect.objectContaining({ body: JSON.stringify({ workspaceId: '4' }) }));
  expect((h.fetch.mock.calls[0][1].headers as Record<string, string>).authorization).toBe('Bearer user-token');
  await vi.waitFor(() => expect(h.assign).toHaveBeenCalledWith('https://github.com/apps/x/installations/new?state=a'));
});

it('tells a member without rights who connects, with no button', () => {
  panel({ canManage: false });
  expect(screen.getByText('An owner or admin connects GitHub.')).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
});

it('asks to finish a pending installation and shows the button again', () => {
  githubInstalls.set([install('pending')]);
  panel();
  expect(screen.getByText('Finish the installation on GitHub, then return here.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
});

it('lists repositories of an active install with link, status and mode; hides removed and other workspaces', () => {
  githubInstalls.set([install('active')]);
  githubRepos.set([repo(), repo({ repoId: 8n, fullName: 'acme/web', status: 'drawing' }), repo({ repoId: 9n, fullName: 'acme/old', status: 'removed' }), repo({ repoId: 10n, fullName: 'other/x', workspaceId: 5n })]);
  panel();
  expect(screen.getByText('Connected to acme.')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'acme/api' }).getAttribute('href')).toContain('#b=main-api');
  expect(screen.getByText('Ready')).toBeInTheDocument();
  expect(screen.getByText('Drawing…')).toBeInTheDocument();
  expect(screen.getAllByText('Compare mode: Frozen at open')).toHaveLength(2);
  expect(screen.queryByText('acme/old')).toBeNull();
  expect(screen.queryByText('other/x')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1); // the drawing one only
});

it("offers Try again on a drawing repository, and shows the server's 409 sentence in the alert", async () => {
  githubInstalls.set([install('active')]);
  githubRepos.set([repo({ status: 'drawing' })]);
  h.fetch.mockResolvedValue(Response.json({ error: 'REJECTED: this board is not failed or stuck, so nothing was sent.' }, { status: 409 }));
  const { unmount } = panel();
  await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(h.fetch).toHaveBeenCalledWith('/api/plugins/github/retry', expect.objectContaining({ body: JSON.stringify({ repoId: '7' }) }));
  expect((await screen.findByRole('alert')).textContent).toBe('REJECTED: this board is not failed or stuck, so nothing was sent.');
  unmount();
  panel({ canManage: false });
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('shows a failed repository with its error and Try again for managers only', async () => {
  githubInstalls.set([install('active')]);
  githubRepos.set([repo({ status: 'failed', error: 'boom' })]);
  h.fetch.mockResolvedValue(Response.json({ outcome: 'sent' }));
  const { unmount } = panel();
  expect(screen.getByText('Could not draw: boom')).toBeInTheDocument();
  await fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(h.fetch).toHaveBeenCalledWith('/api/plugins/github/retry', expect.objectContaining({ body: JSON.stringify({ repoId: '7' }) }));
  unmount();
  panel({ canManage: false });
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('says when the daily limit is reached', () => {
  githubInstalls.set([install('active', true)]);
  panel();
  expect(screen.getByText("This workspace reached today's limit of 100 boards. Pull requests opened now get no board.")).toBeInTheDocument();
});

it('says GitHub was disconnected and offers Connect again', () => {
  githubInstalls.set([install('removed')]);
  panel();
  expect(screen.getByText('GitHub was disconnected. Boards stay.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeInTheDocument();
});

it('disables the buttons when the page is disabled', () => {
  panel({ disabled: true });
  expect(screen.getByRole('button', { name: 'Connect GitHub' })).toBeDisabled();
});

it("shows the server's sentence in an alert when connect is refused", async () => {
  h.fetch.mockResolvedValue(Response.json({ error: 'REJECTED: github rule: the GitHub plugin is off.' }, { status: 403 }));
  panel();
  await fireEvent.click(screen.getByRole('button', { name: 'Connect GitHub' }));
  expect((await screen.findByRole('alert')).textContent).toBe('REJECTED: github rule: the GitHub plugin is off.');
  expect(h.assign).not.toHaveBeenCalled();
});

it('shows the refused-setup sentence when the page URL says so', () => {
  h.loc.search = '?workspace=4&github=refused';
  panel();
  expect(screen.getByRole('alert').textContent).toBe('GitHub did not confirm that your account can manage that installation. Nothing was connected.');
});
