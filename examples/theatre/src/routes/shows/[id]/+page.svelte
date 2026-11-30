<script lang="ts">
  import { page } from '$app/state';
  import { getShow, showCredits, showPerformances } from '$lib/db/queries';
  import { formatDateRange } from '$lib/format';
  import { otherPeople } from '$lib/people';
  import { liveRoom } from '$lib/presence.svelte';
  import PerformanceForm from '$lib/show/PerformanceForm.svelte';
  import PerformanceList from '$lib/show/PerformanceList.svelte';
  import ShowEditor from '$lib/show/ShowEditor.svelte';
  import { live, sync } from '$lib/sync.svelte';
  import { Badge, Button, CreditList, DetailHeader, PresenceBadges, SectionHeader } from '$lib/ui';

  const show = live((db) => getShow(db, page.params.id!));
  const credits = live((db) => showCredits(db, page.params.id!));
  const performances = live((db) => showPerformances(db, page.params.id!));

  const room = liveRoom('shows', () => page.params.id);

  let editing = $state(false);
</script>

<svelte:head>
  <title>{show.current?.title ?? 'Show'} · Theatre</title>
</svelte:head>

{#snippet edit()}
  <Button size="sm" onclick={() => (editing = true)}>Edit</Button>
{/snippet}

{#if show.current}
  {@const current = show.current}
  <DetailHeader
    title={current.title ?? 'Untitled show'}
    meta={[current.venue_name, formatDateRange(current.opening_date, current.closing_date)]}
    back={{ href: '/', label: 'All shows' }}
    action={sync.session && !editing ? edit : undefined}
  >
    {#if current.status === 'draft'}<Badge tone="muted">Draft</Badge>{/if}
    {#if current.venue}
      <a href="/venues/{current.venue}" class="link ml-2 text-sm">About the venue</a>
    {/if}
    <PresenceBadges members={otherPeople(room.members)} class="mt-2" />
  </DetailHeader>

  {#if editing}
    <ShowEditor show={current} {room} ondone={() => (editing = false)} />
  {:else if current.description}
    <p class="mb-8 max-w-2xl leading-relaxed whitespace-pre-line">{current.description}</p>
  {/if}

  <section class="mb-8">
    <SectionHeader title="Cast and crew" />
    <CreditList groups={credits.current ?? []} />
  </section>

  <section>
    <SectionHeader title="Performances" />
    <PerformanceList performances={performances.current ?? []} editable={Boolean(sync.session)} />
    {#if sync.session}
      <PerformanceForm showId={current.id} {room} />
    {/if}
  </section>
{:else if show.current === null}
  <DetailHeader title="Show not found" back={{ href: '/', label: 'All shows' }} />
{/if}
