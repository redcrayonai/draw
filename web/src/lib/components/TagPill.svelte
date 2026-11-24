<script lang="ts">
  import { tagHue } from '$lib/folders';
  let { tag, count, active = false, onclick }: {
    tag: string;
    count?: number;
    active?: boolean;
    onclick?: () => void;
  } = $props();
  // The canvas palette lives in client/, outside this package: the eight dot colors are repeated here.
  const DOT: Record<string, string> = {
    red: '#e5484d', orange: '#f76b15', yellow: '#e5b800', green: '#30a46c',
    teal: '#12a594', blue: '#3e63dd', purple: '#8e4ec6', pink: '#d6409f',
  };
  const name = $derived(tag.replace(/^#/, ''));
</script>

{#snippet body()}<span class="dot" style:background={DOT[tagHue(name)]}></span><span class="name">{name}</span>{#if count !== undefined}<span class="count num">{count}</span>{/if}{/snippet}

{#if onclick}
  <button type="button" class="tag-pill" class:active aria-pressed={active} title={name} {onclick}>{@render body()}</button>
{:else}
  <span class="tag-pill" title={name}>{@render body()}</span>
{/if}

<style>
  .active { border-color: var(--rc-sel); background: var(--rc-sel-soft); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; }
  .name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
  .count { flex: none; color: var(--rc-muted); }
</style>
