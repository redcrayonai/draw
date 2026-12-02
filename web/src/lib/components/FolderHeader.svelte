<script lang="ts">
  import type { Snippet } from 'svelte';
  import { appHref } from '$lib/boards';
  import { canAddTo, sharedThrough, shareLine, hiddenAbove, audienceChange, changeLines, withoutAdmins, myFolders, folderGrants, folderTeamGrants, type MyFolder } from '$lib/folders';
  import { workspaceMembers, workspaceTeams, type Workspace } from '$lib/workspaces';
  import { callReducer } from '$lib/reducer';
  import TagEditor from './TagEditor.svelte';
  import FolderAccess from './FolderAccess.svelte';
  import MoveToFolderDialog from './MoveToFolderDialog.svelte';
  import Button from './Button.svelte';
  let { workspace, path, count, tools, canBoard, canFolder, disabled = false, onnewboard, oncreatefolder, tags = [], suggestions = [], onrename, ondelete, ontags }: {
    /** the workspace the page shows; none on All boards */
    workspace?: Workspace;
    /** the shown folder's path, root first; [] at a top level */
    path: MyFolder[];
    count: string;
    /** search and sort */
    tools: Snippet;
    canBoard: boolean;
    canFolder: boolean;
    disabled?: boolean;
    onnewboard: () => void;
    /** each rejects with the reducer's sentence */
    oncreatefolder: (name: string) => Promise<void>;
    tags?: string[];
    suggestions?: string[];
    onrename: (name: string) => Promise<void>;
    ondelete: () => Promise<void>;
    ontags: (tags: string[]) => Promise<void>;
  } = $props();
  const folder = $derived(path.at(-1));
  // the module's rules: rename and tag need folder editor, delete needs folder manager
  const canEdit = $derived(!!folder && canAddTo(folder, workspace?.role ?? ''));
  // a folder's managers delete it, or move it with everything inside it (its id stays, so the page stays on it)
  const canDelete = $derived(folder?.role === 'manager');
  const workspaceFolders = $derived(folder ? $myFolders.filter(f => f.workspaceId === folder.workspaceId) : []);
  const moveChange = (to: bigint) => {
    const members = $workspaceMembers.filter(m => m.workspaceId === folder!.workspaceId);
    // an owner or admin keeps every folder, so their grants never gain or lose anything
    const keys = audienceChange(folder!.id, to, workspaceFolders, withoutAdmins($folderGrants, members), $folderTeamGrants, true);
    return changeLines(keys, members, $workspaceTeams.filter(t => t.workspaceId === folder!.workspaceId), workspace?.name ?? 'the workspace');
  };
  // anyone who sees the folder sees what its chain shares; only its managers change it (FolderAccess)
  const shared = $derived(folder ? sharedThrough(path, folder.id, $folderGrants, $folderTeamGrants, $workspaceTeams.filter(t => t.workspaceId === folder.workspaceId), workspace?.name ?? 'the workspace', $workspaceMembers.filter(m => m.workspaceId === folder.workspaceId)) : null);
  const folderHref = (id?: bigint) => appHref(`/dashboard?workspace=${workspace?.id}${id ? `&folder=${id}` : ''}`);

  let open = $state<'new' | 'folder' | null>(null);
  let form = $state<'folder' | 'rename' | 'delete' | 'move' | null>(null);
  let text = $state('');
  let busy = $state(false);
  let error = $state('');
  let input = $state<HTMLInputElement>();
  $effect(() => input?.focus());
  const ready = $derived(form === 'delete' ? text === folder?.name : !!text.trim() && !(form === 'rename' && text.trim() === folder?.name));

  // open for one folder: moving to another folder closes it
  let sharingFor = $state<bigint>();
  const sharing = $derived(!!folder && sharingFor === folder.id);
  let opener: HTMLElement | undefined;
  function share() {
    const from = document.activeElement as HTMLElement | null;
    // from the menu, focus goes back to the menu's button: the item is gone once the menu closes
    opener = (from?.closest('.pop') ? from.closest('.menu')?.querySelector('button') : from) ?? undefined;
    form = null;
    sharingFor = folder?.id;
  }
  function unshare() {
    sharingFor = undefined;
    opener?.focus();
  }

  function start(next: typeof form) {
    if (busy) return;
    sharingFor = undefined;
    text = next === 'rename' ? folder?.name ?? '' : '';
    error = '';
    form = next;
  }

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy || disabled || !ready) return;
    busy = true;
    error = '';
    try {
      if (form === 'folder') await oncreatefolder(text.trim());
      else if (form === 'rename') await onrename(text.trim());
      else await ondelete();
      form = null;
    } catch (err) {
      error = err instanceof Error ? err.message : String(err); // the reducer's sentence, verbatim
    } finally {
      busy = false;
    }
  }

  function menuKey(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !open) return;
    e.stopPropagation(); // Escape closes this menu, not the inspector
    open = null;
    (e.currentTarget as HTMLElement).closest('.menu')?.querySelector('button')?.focus();
  }
</script>

<svelte:window onclick={(e) => { if (open && !(e.target as Element).closest?.('.menu')) open = null; }} />

{#snippet menu(key: 'new' | 'folder', label: string, items: [string, () => void, string?][], narrow = false)}
  <div class="menu" class:narrow-only={narrow}>
    <Button variant={key === 'new' ? 'primary' : 'secondary'} {disabled} aria-expanded={open === key} onkeydown={menuKey} onclick={() => (open = open === key ? null : key)}>{label}<span class="caret" aria-hidden="true">▾</span></Button>
    {#if open === key}
      <div class="pop">
        {#each items as [item, run, cls] (item)}<button type="button" class={cls} onkeydown={menuKey} onclick={() => { open = null; run(); }}>{item}</button>{/each}
      </div>
    {/if}
  </div>
{/snippet}

{#snippet toolRow()}
  <div class="tools">
    {@render tools()}
    {#if folder}
      <span class="share-wide"><Button aria-expanded={sharing} onclick={share}>share folder</Button></span>
      <!-- on a phone the share button moves into this menu -->
      {@render menu('folder', 'folder actions', [['share folder', share, 'narrow-only'], ...(canEdit ? [['rename', () => start('rename')]] : []), ...(canDelete ? [['move folder', () => start('move')]] : []), ...(canDelete ? [['delete', () => start('delete')]] : [])] as [string, () => void, string?][], !canEdit && !canDelete)}
    {/if}
    {#if canFolder}
      {@render menu('new', 'new', [...(canBoard ? [['board', onnewboard]] : []), ['folder', () => start('folder')]] as [string, () => void][])}
    {:else if canBoard}
      <Button variant="primary" {disabled} onclick={onnewboard}>new board</Button>
    {/if}
  </div>
{/snippet}

<!-- A folder page gives the path a row of its own; the count and the tools share the second row. -->
<header class="header">
  {#if folder && workspace}
    <h1 class="path"><a class="crumb root" href={folderHref()}>{workspace.name}</a>{#each path.slice(0, -1) as f (f.id)}{' '}<span class="sep" aria-hidden="true">/</span>{' '}<a class="crumb" href={folderHref(f.id)}>{f.name}</a>{/each}{' '}<span class="sep" aria-hidden="true">/</span>{' '}<span class="here" aria-current="page">{folder.name}</span></h1>
    <div class="bar">
      <span class="count num">{count}</span>
      {@render toolRow()}
    </div>
  {:else}
    <div class="bar">
      <div class="title"><h1>Boards</h1><span class="count num">{count}</span></div>
      {@render toolRow()}
    </div>
  {/if}
</header>

{#if form === 'move' && folder}
  <div class="move">
    <MoveToFolderDialog subject={{ kind: 'folder', id: folder.id, name: folder.name }} folders={workspaceFolders} current={folder.parentId} change={moveChange}
      onmove={(to) => callReducer((c) => c.reducers.moveFolder({ folderId: folder.id, parentId: to }))} root={workspace?.role !== 'guest'} onclose={() => (form = null)} />
  </div>
{:else if form}
  <form class="dialog" aria-label={form === 'folder' ? 'New folder' : `${form === 'rename' ? 'Rename' : 'Delete'} ${folder?.name}`} onsubmit={submit}>
    {#if form === 'delete'}
      <p class="prose">Delete the folder “{folder?.name}”? Its boards and folders move up to {path.at(-2)?.name ?? (hiddenAbove(path) ? 'the folder above' : `the top level of ${workspace?.name}`)}. No board is deleted. Access given through this folder ends.</p>
      <label class="field"><span>Folder name to confirm deletion</span><input bind:this={input} bind:value={text} placeholder={folder?.name} disabled={busy} onkeydown={(e) => e.key === 'Escape' && (form = null)} /></label>
    {:else}
      <label class="field"><span>Folder name</span><input bind:this={input} bind:value={text} disabled={busy} onkeydown={(e) => e.key === 'Escape' && (form = null)} /></label>
    {/if}
    <div class="row">
      <Button type="button" disabled={busy} onclick={() => (form = null)}>cancel</Button>
      <Button variant="primary" type="submit" disabled={busy || disabled || !ready}>{form === 'folder' ? 'create folder' : form === 'rename' ? 'save name' : 'delete folder'}</Button>
    </div>
    {#if error}<p class="alert" role="alert">{error}</p>{/if}
  </form>
{/if}

{#if sharing && folder}
  <FolderAccess {folder} {path} {disabled} onclose={unshare} />
{/if}

{#if folder && (shared || tags.length || canEdit)}
  <div class="strip">
    {#if shared}<p class="shared">{shareLine(shared, 'folder')}</p>{/if}
    {#if tags.length || canEdit}
      <div class="tag-group" role="group" aria-label="Folder tags"><TagEditor {tags} {suggestions} disabled={disabled || !canEdit} onchange={ontags} /></div>
    {/if}
  </div>
{/if}

<style>
  /* One row while it fits: the path gives way first, then the search box. A narrow content
     column (container query: the inspector takes width too) puts the tools on a row of their own. */
  .header { container-type: inline-size; margin-bottom: 16px; }
  .bar { display: flex; align-items: center; justify-content: space-between; gap: 12px 16px; }
  .title { display: flex; align-items: baseline; gap: 12px; flex: 1 1 260px; min-width: 0; }
  h1 { font: 600 22px/1.2 var(--rc-sans); letter-spacing: -0.01em; color: var(--rc-ink); margin: 0; }
  .path { display: flex; align-items: baseline; gap: 6px; min-width: 0; margin-bottom: 12px; overflow: hidden; white-space: nowrap; }
  /* the middle crumbs give way first (the large shrink factor); the workspace and the folder's own name last */
  .crumb.root { flex-shrink: 10; min-width: 6ch; }
  .crumb { flex: 0 1000 auto; min-width: 3ch; overflow: hidden; text-overflow: ellipsis; font-weight: 400; color: var(--rc-muted); text-decoration: none; }
  .crumb:hover { color: var(--rc-ink); text-decoration: underline; }
  .sep { flex: none; font-weight: 400; color: var(--rc-faint); }
  .here { flex: 0 0.01 auto; min-width: 4ch; overflow: hidden; text-overflow: ellipsis; }
  .count { flex: none; font: 400 13px/1.2 var(--rc-sans); color: var(--rc-muted); }
  .tools { display: flex; align-items: center; gap: 8px 12px; flex: 0 1 auto; min-width: 0; }
  .tools :global(.wrap) { flex: 0 1 220px; min-width: 140px; }
  @container (max-width: 760px) {
    .bar { flex-wrap: wrap; }
    .title { flex-basis: 100%; }
    .tools { flex-wrap: wrap; }
  }
  .menu { position: relative; }
  .caret { font-size: 9px; color: var(--rc-muted); }
  .pop { position: absolute; z-index: 10; top: calc(100% + 4px); right: 0; display: flex; flex-direction: column; min-width: 140px; padding: 4px;
    border: 1px solid var(--rc-border); border-radius: var(--rc-r-md); background: var(--rc-card); box-shadow: var(--rc-shadow); }
  .pop button { min-height: 30px; padding: 0 10px; border: 0; border-radius: var(--rc-r-sm); background: transparent; text-align: left;
    font: 500 13px/1 var(--rc-sans); color: var(--rc-ink); cursor: pointer; }
  .pop button:hover { background: var(--rc-hover); }
  .dialog { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: flex-end; border: 1px solid var(--rc-border);
    border-radius: var(--rc-r-lg); background: var(--rc-card); padding: 20px; margin-bottom: 20px; }
  .prose { flex-basis: 100%; margin: 0; font: 400 13px/1.5 var(--rc-sans); color: var(--rc-ink); }
  .field { display: flex; flex-direction: column; gap: 6px; flex: 1 1 260px; min-width: min(260px, 100%); font: 500 12px/1 var(--rc-sans); color: var(--rc-muted); }
  input { height: 36px; border: 1px solid var(--rc-border); border-radius: var(--rc-r-md); background: var(--rc-raised);
    padding: 0 12px; font: 400 13px/1 var(--rc-sans); color: var(--rc-ink); }
  .row { display: flex; gap: 8px; }
  .row :global(.btn) { min-height: 36px; }
  .move { max-width: 480px; margin-bottom: 20px; }
  .alert { flex-basis: 100%; }
  .strip { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin: -4px 0 16px; }
  .shared { margin: 0; font: 400 13px/1.5 var(--rc-sans); color: var(--rc-ink); overflow-wrap: anywhere; }
  .tag-group { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  /* "share folder" is a button on desktop; on a phone it moves into "folder actions" */
  .narrow-only { display: none; }
  @media (max-width: 600px) {
    .share-wide { display: none; }
    .narrow-only { display: block; }
    .tools { width: 100%; }
    .tools :global(.wrap) { flex: 1 1 100%; }
    .dialog { flex-direction: column; align-items: stretch; }
  }
</style>
