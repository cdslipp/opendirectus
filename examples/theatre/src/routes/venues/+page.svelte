<script lang="ts">
  import { listVenues } from '$lib/db/queries';
  import { live } from '$lib/sync.svelte';
  import { ListRow, MetaRow, PageHeader, RowLink } from '$lib/ui';

  const venues = live((db) => listVenues(db));
</script>

<svelte:head>
  <title>Venues · Theatre</title>
</svelte:head>

<PageHeader title="Venues" />

{#if venues.current?.length}
  <ul class="bordered-list">
    {#each venues.current as venue (venue.id)}
      <ListRow>
        <RowLink href="/venues/{venue.id}">
          <span class="block truncate font-semibold text-ink">{venue.name ?? 'Unnamed venue'}</span>
          <MetaRow items={[venue.city, venue.capacity ? `${venue.capacity} seats` : null]} />
        </RowLink>
      </ListRow>
    {/each}
  </ul>
{:else if venues.current}
  <p class="bordered-empty">No venues yet.</p>
{/if}
