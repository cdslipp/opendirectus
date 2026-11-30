<script lang="ts">
  import { listPeople } from '$lib/db/queries';
  import { live } from '$lib/sync.svelte';
  import { ListRow, PageHeader, RowLink } from '$lib/ui';

  const people = live((db) => listPeople(db));
</script>

<svelte:head>
  <title>People · Theatre</title>
</svelte:head>

<PageHeader title="People" />

{#if people.current?.length}
  <ul class="bordered-list">
    {#each people.current as person (person.id)}
      <ListRow>
        <RowLink href="/people/{person.id}">
          <span class="block truncate font-semibold text-ink">{person.full_name ?? 'Unnamed'}</span>
          {#if person.pronouns}<span class="block text-xs text-ink-muted">{person.pronouns}</span>{/if}
        </RowLink>
      </ListRow>
    {/each}
  </ul>
{:else if people.current}
  <p class="bordered-empty">No people yet.</p>
{/if}
