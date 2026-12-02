<script lang="ts">
  import { folderPath, moveTargets, type MyFolder } from '$lib/folders';
  import Button from './Button.svelte';
  type Lines = { gains: string[]; loses: string[]; stronger: string[]; weaker: string[] };
  let { subject, folders, current, change, onmove, onclose, root = true, history = false }: {
    /** what moves: a board, or a folder with everything inside it */
    subject: { kind: 'board' | 'folder'; id: bigint; name: string };
    /** the folders of the subject's workspace */
    folders: MyFolder[];
    /** where the subject is now; 0n = the workspace root */
    current: bigint;
    /** who gains and loses access, and whose role changes, by a move to `to` */
    change: (to: bigint) => Lines;
    /** rejects with the reducer's sentence */
    onmove: (to: bigint) => Promise<void>;
    onclose: () => void;
    /** false for a workspace guest, who cannot file at the root */
    root?: boolean;
    /** the board is a snapshot of an imported history */
    history?: boolean;
  } = $props();
  const id = $props.id();
  let to = $state('');
  let busy = $state(false);
  let error = $state('');
  let form = $state<HTMLFormElement>();
  $effect(() => form?.querySelector('input')?.focus()); // opening the dialog is asking to choose
  const label = (folderId: bigint) => (folderId ? folderPath(folders, folderId).map(f => f.name).join(' / ') : 'Workspace root');
  // the module's destinations: the root for any full member, a folder for its editors and managers
  const options = $derived(moveTargets(folders, root, subject.kind === 'folder' ? subject.id : undefined)
    .filter(o => o !== current).map(o => ({ id: o, label: label(o) }))
    .sort((a, b) => (a.id === 0n ? -1 : b.id === 0n ? 1 : a.label.localeCompare(b.label))));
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
<form bind:this={form} class="dialog" aria-label={`Move ${subject.name} to a folder`} onsubmit={submit}>
  <fieldset disabled={busy}>
    <legend>Move to</legend>
    {#each options as o (o.id)}
      <label><input type="radio" name={id} value={o.id.toString()} bind:group={to} onkeydown={esc} />{o.label}</label>
    {:else}
      <p class="quiet">{subject.kind === 'folder' ? 'There is no folder you can move this folder to.' : 'There is no folder you can add boards to.'}</p>
    {/each}
  </fieldset>
  {#if history}<p class="quiet">This board is a snapshot of an imported history: the whole history and its branches move with it.</p>{/if}
  {#if delta}
    <div class="delta" role="status">
      {#if delta.gains.length}<p>Gains access: {delta.gains.join(', ')}</p>{/if}
      {#if delta.loses.length}<p>Loses access: {delta.loses.join(', ')}</p>{/if}
      {#if delta.stronger.length}<p>Stronger access: {delta.stronger.join(', ')}</p>{/if}
      {#if delta.weaker.length}<p>Weaker access: {delta.weaker.join(', ')}</p>{/if}
      <!-- a hidden folder above either end is a gain or a loss, so this line never hides one -->
      {#if !delta.gains.length && !delta.loses.length && !delta.stronger.length && !delta.weaker.length}<p>No change in who can open this {subject.kind}</p>{/if}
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
