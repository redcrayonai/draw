<script lang="ts">
  import { callReducer } from '$lib/reducer';
  import { appHref } from '$lib/boards';
  import { folderGrants, folderTeamGrants, grantsOn, type MyFolder } from '$lib/folders';
  import { myWorkspaces, workspaceMembers, workspaceTeams, memberLabel } from '$lib/workspaces';
  import Button from './Button.svelte';
  let { folder, path, disabled = false, onclose }: {
    folder: MyFolder;
    /** root first, ending with `folder` */
    path: MyFolder[];
    disabled?: boolean;
    onclose: () => void;
  } = $props();
  const workspace = $derived($myWorkspaces.find(w => w.id === folder.workspaceId));
  const manager = $derived(folder.role === 'manager');
  const roles = ['viewer', 'editor', 'manager'];
  const can: Record<string, string> = { viewer: 'can view', editor: 'can edit', manager: 'can manage' };
  // A guest sees a private roster: people and teams granted here still show, so a manager can take the grant back.
  const members = $derived.by(() => {
    const roster = new Map($workspaceMembers.filter(m => m.workspaceId === folder.workspaceId).map(m => [m.member.toHexString(), m]));
    for (const g of $folderGrants) if (g.folderId === folder.id && !roster.has(g.member.toHexString())) roster.set(g.member.toHexString(), { id: g.id, workspaceId: folder.workspaceId, member: g.member, name: '', role: 'folder collaborator' });
    return [...roster.values()];
  });
  const teamName = (id: bigint) => $workspaceTeams.find(t => t.id === id)?.name ?? `Team ${id}`;
  const teams = $derived([...new Set([...$workspaceTeams.filter(t => t.workspaceId === folder.workspaceId).map(t => t.id), ...$folderTeamGrants.filter(g => g.folderId === folder.id).map(g => g.teamId)])]);
  const personName = (hex: string) => { const m = members.find(m => m.member.toHexString() === hex) ?? $workspaceMembers.find(m => m.member.toHexString() === hex); return m ? memberLabel(m) : `Member ${hex.slice(-8)}`; };
  /** One folder's grants as lines people read. */
  const lines = (f: MyFolder) => [
    ...(f.defaultRole !== 'none' ? [`Everyone in ${workspace?.name ?? 'the workspace'} · ${can[f.defaultRole]}`] : []),
    ...$folderTeamGrants.filter(g => g.folderId === f.id).map(g => `Team · ${teamName(g.teamId)} · ${can[g.role]}`),
    ...$folderGrants.filter(g => g.folderId === f.id).map(g => `${personName(g.member.toHexString())} · ${can[g.role]}`),
  ];
  const above = $derived(path.filter(f => f.id !== folder.id && grantsOn(f, $folderGrants, $folderTeamGrants)));
  const folderHref = (f: MyFolder) => appHref(`/dashboard?workspace=${f.workspaceId}&folder=${f.id}`);

  let busy = $state(false);
  let error = $state('');
  let panel = $state<HTMLElement>();
  $effect(() => panel?.querySelector<HTMLElement>('select, a, button')?.focus()); // opening it is asking to look or change
  async function set(e: Event & { currentTarget: HTMLSelectElement }, was: string, operation: Parameters<typeof callReducer>[0]) {
    const select = e.currentTarget;
    if (busy) return;
    busy = true;
    error = '';
    try { await callReducer(operation); }
    catch (err) {
      error = err instanceof Error ? err.message : String(err); // the reducer's sentence, verbatim
      select.value = was; // nothing changed, so the control says so
    } finally { busy = false; }
  }
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onclose(); } };
</script>

{#snippet readonly(items: string[])}
  <ul class="lines">{#each items as line (line)}<li>{line}</li>{/each}</ul>
{/snippet}

<!-- Escape from any control inside closes it -->
<div bind:this={panel} class="dialog workspace-panel" role="dialog" aria-label={`Share ${folder.name}`} tabindex="-1" onkeydown={esc}>
  <div class="head">
    <h2>Share {folder.name}</h2>
    <Button onclick={onclose}>close</Button>
  </div>
  <p class="workspace-hint">Owners and admins manage every folder. Everyone else reaches the boards in this folder, and in the folders inside it, with the strongest role granted here or on a folder above.</p>

  {#each above as f (f.id)}
    <div class="part" role="group" aria-labelledby={`from-${f.id}`}>
      <h3 id={`from-${f.id}`}>From folder <a href={folderHref(f)}>{f.name}</a></h3>
      {@render readonly(lines(f))}
    </div>
  {/each}

  <div class="part" role="group" aria-label={`Shared on ${folder.name}`}>
    {#if above.length}<h3>On {folder.name}</h3>{/if}
    {#if manager}
      {#if workspace && !workspace.personal}
        <label class="workspace-field">Workspace members
          <select value={folder.defaultRole} disabled={disabled || busy} onchange={e => set(e, folder.defaultRole, c => c.reducers.setFolderAccess({ folderId: folder.id, role: e.currentTarget.value }))}>
            <option value="none">Only the people and teams below</option><option value="viewer">Everyone can view</option><option value="editor">Everyone can edit</option>
          </select>
        </label>
      {/if}
      <div class="workspace-list">
        {#if workspace && !workspace.personal}
          {#each teams as teamId (teamId)}
            {@const role = $folderTeamGrants.find(g => g.folderId === folder.id && g.teamId === teamId)?.role ?? ''}
            <label class="workspace-row"><span class="workspace-name">Team · {teamName(teamId)}</span>
              <select aria-label={`Folder role for team ${teamName(teamId)}`} value={role} disabled={disabled || busy} onchange={e => set(e, role, c => c.reducers.setFolderTeam({ folderId: folder.id, teamId, role: e.currentTarget.value }))}>
                <option value="">No team grant</option>{#each roles as r}<option value={r}>{r}</option>{/each}
              </select>
            </label>
          {/each}
        {/if}
        {#each members as m (m.member.toHexString())}
          {@const role = $folderGrants.find(g => g.folderId === folder.id && g.member.isEqual(m.member))?.role ?? ''}
          <label class="workspace-row"><span class="workspace-name">{memberLabel(m)} · {m.role}</span>
            <select aria-label={`Folder role for ${memberLabel(m)}`} value={role} disabled={disabled || busy} onchange={e => set(e, role, c => c.reducers.setFolderMember({ folderId: folder.id, member: m.member, role: e.currentTarget.value }))}>
              <option value="">No individual grant</option>{#each roles as r}<option value={r}>{r}</option>{/each}
            </select>
          </label>
        {/each}
      </div>
    {:else}
      {@const here = lines(folder)}
      {#if here.length}{@render readonly(here)}{:else}<p class="workspace-hint">Not shared on this folder itself.</p>{/if}
      <p class="workspace-hint">Only a manager of this folder can change who it is shared with.</p>
    {/if}
  </div>
  {#if error}<p class="alert" role="alert">{error}</p>{/if}
</div>

<style>
  /* the folder forms' frame; the controls inside are the board access panel's */
  .dialog { display: flex; flex-direction: column; gap: 12px; margin-bottom: 20px; padding: 20px; border: 1px solid var(--rc-border); border-radius: var(--rc-r-lg); background: var(--rc-card); }
  .dialog:focus { outline: none; }
  .head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
  .dialog h2 { margin: 0; font: 600 15px/1.3 var(--rc-sans); color: var(--rc-ink); overflow-wrap: anywhere; }
  .dialog h3 { margin: 0 0 6px; font: 500 12px/1.4 var(--rc-sans); color: var(--rc-muted); }
  .dialog h3 a { color: var(--rc-ink); }
  .part { min-width: 0; }
  .lines { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; font: 400 13px/1.5 var(--rc-sans); color: var(--rc-ink); overflow-wrap: anywhere; }
  .dialog .workspace-hint { margin: 0; }
  .dialog .workspace-list { margin-top: 0; }
</style>
