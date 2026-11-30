<script lang="ts">
  import { sync } from '$lib/sync.svelte';
  import { focusRing } from '$lib/ui/buttonStyles';

  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' });

  const label = $derived.by(() => {
    if (!sync.db) return 'Opening database';
    if (sync.syncing) return 'Syncing';
    if (!sync.online) return 'Offline';
    if (sync.error) return 'Sync error';
    return sync.lastSynced ? `Synced ${time.format(sync.lastSynced)}` : 'Not synced yet';
  });

  const tone = $derived(!sync.online || sync.error ? 'bg-earth' : sync.syncing ? 'bg-highlight' : 'bg-accent');
</script>

<div class="flex items-center gap-3 text-xs text-ink-muted">
  <button
    type="button"
    class="flex items-center gap-1.5 eyebrow hover:text-ink {focusRing}"
    onclick={() => sync.syncNow()}
    title={sync.error ?? 'Sync now'}
  >
    <span class="h-2 w-2 {tone}" aria-hidden="true"></span>
    <span role="status">{label}</span>
  </button>
  {#if sync.pending > 0}
    <span>{sync.pending} pending</span>
  {/if}
  {#if sync.schemaChanged}
    <span title="Directus has a newer schema. Syncing goes on; new fields appear once the app is rebuilt.">
      Update available
    </span>
  {/if}
</div>
