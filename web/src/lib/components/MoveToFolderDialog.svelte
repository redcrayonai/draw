<script lang="ts">
  import { folderPath, type MyFolder } from '$lib/folders';
  import type { MyBoard } from '$lib/boards';
  import Button from './Button.svelte';
  let { board, folders, current, change, onmove, onclose, root = true }: {
    board: MyBoard;
    /** the folders of the board's workspace */
    folders: MyFolder[];
    /** where the board is now; 0n = the workspace root */
    current: bigint;
    /** names who gains and who loses access by a move to `to` */
    change: (to: bigint) => { gains: string[]; loses: string[] };
    /** rejects with the reducer's sentence */
    onmove: (to: bigint) => Promise<void>;
    onclose: () => void;
    /** false for a workspace guest, who cannot file at the root */
    root?: boolean;
  } = $props();
  const id = $props.id();
  let to = $state('');
  let busy = $state(false);
  let error = $state('');
  let form = $state<HTMLFormElement>();
  $effect(() => form?.querySelector('input')?.focus()); // opening the dialog is asking to choose
  const label = (folderId: bigint) => folderPath(folders, folderId).map(f => f.name).join(' / ');
  // the module takes a board into a folder from its editors and managers; the root from any full member
  const options = $derived([
    ...(root ? [{ id: 0n, label: 'Workspace root' }] : []),
    ...folders.filter(f => f.role === 'editor' || f.role === 'manager').map(f => ({ id: f.id, label: label(f.id) })).sort((a, b) => a.label.localeCompare(b.label)),
  ].filter(o => o.id !== current));
  const delta = $derived(to === '' ? null : change(BigInt(to)));
  const esc = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) { e.stopPropagation(); onclose(); } };

  async function submit(e: SubmitEvent) {
    e.preventDefault();
    if (busy || to === '') return;
    busy = true;
    error = '';
    try {
      await onmove(BigInt(to));
      onclose();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err); // the reducer's sentence, verbatim
    } finally {
      busy = false;
    }
  }
</script>

<!-- Escape on any control cancels, as in NewBoardDialog -->
<form bind:this={form} class="dialog" aria-label={`Move ${board.name} to a folder`} onsubmit={submit}>
  <fieldset disabled={busy}>
    <legend>Move to</legend>
    {#each options as o (o.id)}
      <label><input type="radio" name={id} value={o.id.toString()} bind:group={to} onkeydown={esc} />{o.label}</label>
    {:else}
      <p class="quiet">There is no folder you can add boards to.</p>
    {/each}
  </fieldset>
  {#if delta}
    <div class="delta" role="status">
      {#if delta.gains.length}<p>Gains access: {delta.gains.join(', ')}</p>{/if}
      {#if delta.loses.length}<p>Loses access: {delta.loses.join(', ')}</p>{/if}
      {#if !delta.gains.length && !delta.loses.length}<p>No change in who can open this board</p>{/if}
    </div>
  {/if}
  <div class="actions">
    <Button type="button" disabled={busy} onclick={onclose} onkeydown={esc}>cancel</Button>
    <Button variant="primary" type="submit" disabled={busy || !delta} onkeydown={esc}>{busy ? 'moving…' : 'move'}</Button>
  </div>
  {#if error}<p class="alert" role="alert">{error}</p>{/if}
</form>

<style>
  .dialog { display: flex; flex-direction: column; gap: 12px; border: 1px solid var(--rc-border); border-radius: var(--rc-r-lg); background: var(--rc-card); padding: 14px; }
  fieldset { display: flex; flex-direction: column; gap: 4px; margin: 0; padding: 0; border: 0; min-width: 0; }
  legend { padding: 0; margin-bottom: 6px; font: 500 12px/1 var(--rc-sans); color: var(--rc-muted); }
  label { display: flex; align-items: center; gap: 8px; min-height: 28px; font: 400 13px/1.3 var(--rc-sans); color: var(--rc-ink); overflow-wrap: anywhere; cursor: pointer; }
  input { flex: none; margin: 0; accent-color: var(--rc-sel); }
  .delta p, .quiet { margin: 0; font: 400 12px/1.5 var(--rc-sans); color: var(--rc-ink); }
  .quiet { color: var(--rc-muted); }
  .actions { display: flex; gap: 8px; }
</style>
