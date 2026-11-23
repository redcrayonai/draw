<script lang="ts">
  import TagPill from './TagPill.svelte';
  let { tags, suggestions, disabled = false, onchange }: {
    tags: string[];
    suggestions: string[];
    disabled?: boolean;
    /** rejects with the reducer's sentence */
    onchange: (tags: string[]) => Promise<void>;
  } = $props();
  let adding = $state(false);
  let text = $state('');
  let error = $state('');
  let busy = $state(false);
  let input = $state<HTMLInputElement>();
  $effect(() => input?.focus());
  const options = $derived(suggestions.filter(s => !tags.includes(s)));

  async function save(next: string[]): Promise<boolean> {
    if (busy) return false;
    busy = true;
    error = '';
    try {
      await onchange(next);
      return true;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      return false;
    } finally {
      busy = false;
    }
  }

  async function add(e: SubmitEvent) {
    e.preventDefault();
    if (!text.trim()) return;
    if (await save([...tags, text])) { text = ''; adding = false; }
  }
</script>

<div class="editor">
  {#each tags as tag (tag)}
    <span class="item">
      <TagPill {tag} />
      {#if !disabled}<button type="button" class="remove" aria-label={`Remove tag ${tag}`} disabled={busy} onclick={() => save(tags.filter(t => t !== tag))}>×</button>{/if}
    </span>
  {/each}
  {#if !disabled}
    {#if adding}
      <form aria-label="Add tag" onsubmit={add}>
        <input bind:this={input} bind:value={text} aria-label="Tag name" list="tag-options" maxlength="40" disabled={busy}
          onkeydown={(e) => e.key === 'Escape' && (adding = false)} />
        <datalist id="tag-options">{#each options as o (o)}<option value={o}></option>{/each}</datalist>
        <button type="submit" disabled={busy || !text.trim()}>add</button>
      </form>
    {:else}
      <button type="button" class="add" aria-label="Add tag" onclick={() => { error = ''; adding = true; }}>+ tag</button>
    {/if}
  {/if}
  {#if error}<p class="alert" role="alert">{error}</p>{/if}
</div>

<style>
  .editor { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .item { display: inline-flex; align-items: center; gap: 2px; }
  .remove { display: inline-grid; place-items: center; min-width: 22px; height: 22px; padding: 0; border: 0; border-radius: 999px;
    background: transparent; color: var(--rc-muted); font: 500 14px/1 var(--rc-sans); cursor: pointer; }
  .remove:hover { color: var(--rc-ink); background: var(--rc-hover); }
  .add { height: 22px; padding: 0 9px; box-sizing: border-box; font: 500 12px/1 var(--rc-sans); color: var(--rc-ink);
    border: 1px dashed var(--rc-divider); border-radius: 999px; background: transparent; cursor: pointer; }
  .add:hover { background: var(--rc-hover); }
  form { display: inline-flex; gap: 6px; align-items: center; }
  input { width: 14ch; height: 22px; box-sizing: border-box; padding: 0 9px; border: 1px solid var(--rc-border); border-radius: 999px;
    background: var(--rc-raised); font: 400 12px/1 var(--rc-sans); color: var(--rc-ink); }
  form button { height: 22px; padding: 0 9px; border: 1px solid var(--rc-divider); border-radius: 999px; background: var(--rc-card);
    color: var(--rc-ink); font: 500 12px/1 var(--rc-sans); cursor: pointer; }
  form button:disabled { opacity: 0.5; cursor: default; }
  .alert { flex-basis: 100%; margin: 0; }
</style>
