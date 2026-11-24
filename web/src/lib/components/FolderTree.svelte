<script lang="ts">
  import type { FolderNode } from '$lib/folders';
  // Rows take the sidebar's .row styles (Sidebar.svelte); depth adds 16px to its 30px .l2 indent.
  let { nodes, current, counts, href }: {
    nodes: FolderNode[];
    /** the folder id the page shows, '' for none */
    current: string;
    counts: Map<bigint, number>;
    href: (folderId: bigint) => string;
  } = $props();
</script>

{#snippet rows(list: FolderNode[])}
  <ul>
    {#each list as node (node.folder.id)}
      <li>
        <a class="row" style:padding-left={`${30 + 16 * node.depth}px`} href={href(node.folder.id)} aria-current={current === node.folder.id.toString() ? 'page' : undefined}>
          <svg class="icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 4.5h4l1.5 1.5h5.5v7h-11z" /></svg><span class="label">{node.folder.name}</span> <span class="count num">{counts.get(node.folder.id) ?? 0}</span>
        </a>
        {#if node.children.length}{@render rows(node.children)}{/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if nodes.length}{@render rows(nodes)}{/if}
