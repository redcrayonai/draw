<script lang="ts">
  import { canvasHref, Button } from '@draw/client';
  import { githubInstalls, githubRepos } from './store';
  import { connect, retry } from './actions';
  let { workspaceId, canManage, disabled = false }: { workspaceId: bigint; canManage: boolean; disabled?: boolean } = $props();
  const install = $derived($githubInstalls.find((i) => i.workspaceId === workspaceId));
  const repos = $derived($githubRepos.filter((r) => r.workspaceId === workspaceId && r.status !== 'removed'));
  const refused = typeof location !== 'undefined' && new URLSearchParams(location.search).get('github') === 'refused';
  let busy = $state('');
  let error = $state('');

  async function run(what: string, f: () => Promise<void>) {
    if (busy) return;
    busy = what;
    error = '';
    try { await f(); }
    catch (e) { error = e instanceof Error ? e.message : String(e); }
    finally { busy = ''; }
  }
  const start = () => run('connect', async () => { location.assign(await connect(workspaceId)); });
  const again = (id: bigint) => run(`retry ${id}`, async () => { await retry(id); });
</script>

<section class="github-panel">
  <h2>GitHub</h2>
  {#if install?.status === 'active'}
    <p class="workspace-hint">Connected to {install.account}.</p>
    {#if install.limited}<p class="workspace-hint" role="status">This workspace reached today's limit of 100 boards. Pull requests opened now get no board.</p>{/if}
    <ul>
      {#each repos as r (r.repoId)}
        <li>
          <a href={canvasHref(r.boardSlug)}>{r.fullName}</a>
          <span>{r.status === 'ready' ? 'Ready' : r.status === 'failed' ? `Could not draw: ${r.error}` : 'Drawing…'}</span>
          <span>Compare mode: Frozen at open</span>
          <!-- A drawing board may be stuck; the server sends again only after 30 quiet minutes and says why otherwise. -->
          {#if (r.status === 'failed' || r.status === 'drawing') && canManage}
            <Button variant="ghost" disabled={disabled || !!busy} onclick={() => again(r.repoId)}>Try again</Button>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !canManage}
    <p class="workspace-hint">An owner or admin connects GitHub.</p>
  {:else}
    <p class="workspace-hint">{install?.status === 'pending' ? 'Finish the installation on GitHub, then return here.' : install?.status === 'removed' ? 'GitHub was disconnected. Boards stay.' : ''}</p>
    <Button disabled={disabled || !!busy} onclick={start}>Connect GitHub</Button>
  {/if}
  {#if busy}<p class="workspace-hint" role="status">Working…</p>{/if}
  {#if refused}<p class="alert" role="alert">GitHub did not confirm that your account can manage that installation. Nothing was connected.</p>{/if}
  {#if error}<p class="alert" role="alert">{error}</p>{/if}
</section>

<style>
  ul { list-style: none; margin: 8px 0 0; padding: 0; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; padding: 6px 0; font: 400 13px/1.4 var(--rc-sans); color: var(--rc-ink); }
  li + li { border-top: 1px solid var(--rc-divider); }
</style>
