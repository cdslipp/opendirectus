<script lang="ts">
  import type { CreditGroup } from '$lib/db/queries';

  /** A show's cast and crew, read-only: already grouped by department and in billing order. */
  let { groups, empty = 'No cast or creative team listed yet.' }: { groups: CreditGroup[]; empty?: string } = $props();
</script>

{#if groups.length}
  <div class="space-y-5 frame border-line bg-surface p-4">
    {#each groups as group (group.department)}
      <section>
        <h3 class="text-[10px] eyebrow text-ink-muted">{group.department}</h3>
        <ul>
          {#each group.credits as credit (credit.id)}
            <li class="flex items-baseline justify-between gap-6 frame-b border-line py-2 last:border-b-0">
              {#if credit.person}
                <a href="/people/{credit.person}" class="link font-semibold">{credit.person_name ?? 'Unknown'}</a>
              {:else}
                <span class="font-semibold text-ink">Unknown</span>
              {/if}
              <span class="shrink-0 text-right text-sm text-ink-muted">{credit.role}</span>
            </li>
          {/each}
        </ul>
      </section>
    {/each}
  </div>
{:else}
  <p class="bordered-empty text-sm">{empty}</p>
{/if}
