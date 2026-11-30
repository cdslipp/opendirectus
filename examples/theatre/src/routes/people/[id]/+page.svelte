<script lang="ts">
  import { page } from '$app/state';
  import { getPerson, personCredits } from '$lib/db/queries';
  import { live } from '$lib/sync.svelte';
  import { Badge, DetailHeader, ListRow, RowLink, SectionHeader } from '$lib/ui';

  const person = live((db) => getPerson(db, page.params.id!));
  const credits = live((db) => personCredits(db, page.params.id!));
</script>

<svelte:head>
  <title>{person.current?.full_name ?? 'Person'} · Theatre</title>
</svelte:head>

{#if person.current}
  {@const current = person.current}
  <DetailHeader
    title={current.full_name ?? 'Unnamed'}
    meta={[current.pronouns]}
    back={{ href: '/people', label: 'All people' }}
  />

  {#if current.bio}
    <p class="mb-8 max-w-2xl leading-relaxed whitespace-pre-line">{current.bio}</p>
  {/if}

  <section>
    <SectionHeader title="Credits" />
    {#if credits.current?.length}
      <ul class="bordered-list">
        {#each credits.current as credit (credit.id)}
          <ListRow>
            <RowLink href="/shows/{credit.show}">
              <span class="flex items-center gap-2">
                <span class="truncate font-semibold text-ink">{credit.show_title ?? 'Untitled show'}</span>
                {#if credit.show_status === 'draft'}<Badge tone="muted">Draft</Badge>{/if}
              </span>
              <span class="block text-xs text-ink-muted">
                {[credit.role, credit.department].filter(Boolean).join(' · ')}
              </span>
            </RowLink>
          </ListRow>
        {/each}
      </ul>
    {:else}
      <p class="bordered-empty text-sm">No credits yet.</p>
    {/if}
  </section>
{:else if person.current === null}
  <DetailHeader title="Person not found" back={{ href: '/people', label: 'All people' }} />
{/if}
