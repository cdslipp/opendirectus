<script lang="ts">
  import { listShows } from '$lib/db/queries';
  import { formatDateRange, formatDateTime } from '$lib/format';
  import { otherPeople } from '$lib/people';
  import { liveRoom } from '$lib/presence.svelte';
  import { live } from '$lib/sync.svelte';
  import { Badge, ListRow, MetaRow, PageHeader, PresenceBadges, RowLink } from '$lib/ui';

  const shows = live((db) => listShows(db));

  // The collection's own room: who is on this page.
  const room = liveRoom('shows', () => null);
  const others = $derived(otherPeople(room.members));
</script>

{#snippet here()}
  <PresenceBadges members={others} />
{/snippet}

<PageHeader
  title="Shows"
  subtitle="What's on, kept on this device and synced with Directus."
  action={others.length ? here : undefined}
/>

{#if shows.current?.length}
  <ul class="bordered-list">
    {#each shows.current as show (show.id)}
      <ListRow>
        <RowLink href="/shows/{show.id}">
          <span class="flex items-center gap-2">
            <span class="truncate font-semibold text-ink">{show.title ?? 'Untitled show'}</span>
            {#if show.status === 'draft'}<Badge tone="muted">Draft</Badge>{/if}
          </span>
          <MetaRow items={[show.venue_name, formatDateRange(show.opening_date, show.closing_date)]} />
          {#snippet trailing()}
            {#if show.next_performance}
              <span class="block text-[10px] eyebrow text-ink-muted">Next</span>
              <span class="text-xs text-ink">{formatDateTime(show.next_performance)}</span>
            {/if}
          {/snippet}
        </RowLink>
      </ListRow>
    {/each}
  </ul>
{:else if shows.current}
  <p class="bordered-empty">No shows yet.</p>
{/if}
