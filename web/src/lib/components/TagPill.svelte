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

{#if onclick}
  <button type="button" class="pill" class:active aria-pressed={active} {onclick}>
    <span class="dot" style:background={DOT[tagHue(name)]}></span>{name}{#if count !== undefined}<span class="count num">{count}</span>{/if}
  </button>
{:else}
  <span class="pill">
    <span class="dot" style:background={DOT[tagHue(name)]}></span>{name}{#if count !== undefined}<span class="count num">{count}</span>{/if}
  </span>
{/if}

<style>
  .pill {
    display: inline-flex; align-items: center; gap: 6px; box-sizing: border-box; height: 22px; padding: 0 9px;
    font: 500 12px/1 var(--rc-sans); color: var(--rc-ink); white-space: nowrap;
    border: 1px solid var(--rc-divider); border-radius: 999px; background: var(--rc-card);
    transition: border-color var(--rc-dur) var(--rc-ease), background var(--rc-dur) var(--rc-ease);
  }
  button.pill { cursor: pointer; }
  button.pill:hover { background: var(--rc-hover); }
  .pill.active { border-color: var(--rc-sel); background: var(--rc-sel-soft); }
  .dot { flex: none; width: 8px; height: 8px; border-radius: 50%; }
  .count { color: var(--rc-muted); }
</style>
