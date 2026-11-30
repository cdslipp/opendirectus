<script lang="ts">
  import type { Performance } from '$lib/db/queries';
  import { formatDateTime } from '$lib/format';
  import { sync } from '$lib/sync.svelte';
  import { Badge, Button } from '$lib/ui';

  let { performances, editable }: { performances: Performance[]; editable: boolean } = $props();
</script>

{#if performances.length}
  <ul class="bordered-list">
    {#each performances as performance (performance.id)}
      <li class="bordered-list-item flex items-center justify-between gap-4 px-3 py-2.5">
        <div class="min-w-0">
          <p class="font-semibold text-ink">{formatDateTime(performance.starts_at) ?? 'Date to be announced'}</p>
          <p class="text-sm text-ink-muted">
            {[performance.venue_name, performance.notes].filter(Boolean).join(' · ')}
          </p>
        </div>
        <div class="flex shrink-0 items-center gap-2">
          {#if performance.sold_out}<Badge tone="warning">Sold out</Badge>{/if}
          {#if editable}
            <Button
              size="sm"
              variant="ghost"
              ariaLabel="Delete the performance on {formatDateTime(performance.starts_at)}"
              onclick={() => sync.write('performances', 'delete', performance.id)}
            >
              Delete
            </Button>
          {/if}
        </div>
      </li>
    {/each}
  </ul>
{:else}
  <p class="bordered-empty text-sm">No performances scheduled.</p>
{/if}
