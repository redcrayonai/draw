<script lang="ts">
  let { workspaceId, canManage, disabled }: { workspaceId: bigint; canManage: boolean; disabled: boolean } = $props();
</script>
<p>panel-{workspaceId} manage-{canManage} disabled-{disabled}</p>
