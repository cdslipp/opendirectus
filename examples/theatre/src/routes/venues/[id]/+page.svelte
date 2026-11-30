<script lang="ts">
  import { page } from '$app/state';
  import { getVenue, venueShows } from '$lib/db/queries';
  import { formatDateRange } from '$lib/format';
  import { live } from '$lib/sync.svelte';
  import { Badge, DetailHeader, ListRow, MetaRow, RowLink, SectionHeader } from '$lib/ui';

  const venue = live((db) => getVenue(db, page.params.id!));
  const shows = live((db) => venueShows(db, page.params.id!));
</script>

<svelte:head>
  <title>{venue.current?.name ?? 'Venue'} · Theatre</title>
</svelte:head>

{#if venue.current}
  {@const current = venue.current}
  <DetailHeader
    title={current.name ?? 'Unnamed venue'}
    meta={[current.city, current.capacity ? `${current.capacity} seats` : null]}
    back={{ href: '/venues', label: 'All venues' }}
  >
    {#if current.address}<p class="text-sm whitespace-pre-line text-ink-muted">{current.address}</p>{/if}
  </DetailHeader>

  {#if current.description}
    <p class="mb-8 max-w-2xl leading-relaxed whitespace-pre-line">{current.description}</p>
  {/if}

  <section>
    <SectionHeader title="Shows here" />
    {#if shows.current?.length}
      <ul class="bordered-list">
        {#each shows.current as show (show.id)}
          <ListRow>
            <RowLink href="/shows/{show.id}">
              <span class="flex items-center gap-2">
                <span class="truncate font-semibold text-ink">{show.title ?? 'Untitled show'}</span>
                {#if show.status === 'draft'}<Badge tone="muted">Draft</Badge>{/if}
              </span>
              <MetaRow items={[formatDateRange(show.opening_date, show.closing_date)]} />
            </RowLink>
          </ListRow>
        {/each}
      </ul>
    {:else}
      <p class="bordered-empty text-sm">No shows at this venue.</p>
    {/if}
  </section>
{:else if venue.current === null}
  <DetailHeader title="Venue not found" back={{ href: '/venues', label: 'All venues' }} />
{/if}
