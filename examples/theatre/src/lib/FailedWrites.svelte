<script lang="ts">
  import { sync } from '$lib/sync.svelte';
  import { Button } from '$lib/ui';
</script>

{#if sync.failed.length}
  <section class="mb-6 frame border-line bg-surface p-4" aria-labelledby="failed-writes">
    <h2 id="failed-writes" class="text-[11px] eyebrow text-earth">Changes the server refused</h2>
    <p class="mt-1 text-sm text-ink-muted">Each row has been put back to the server's version.</p>
    <ul class="mt-3">
      {#each sync.failed as entry (entry.id)}
        <li class="flex items-start justify-between gap-4 frame-b border-line py-2 last:border-b-0">
          <div class="min-w-0 text-sm">
            <p class="font-semibold text-ink">{entry.action} {entry.collection}</p>
            <p class="text-ink-muted">{entry.error}</p>
          </div>
          <Button size="sm" onclick={() => sync.discard(entry.id)}>Discard</Button>
        </li>
      {/each}
    </ul>
  </section>
{/if}
