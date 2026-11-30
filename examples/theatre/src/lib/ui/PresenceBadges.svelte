<script lang="ts">
  import type { Member } from '@directus/presence';
  import { uniquePeople } from '$lib/people';

  /** Initials in each person's presence colour. Renders nothing when there's nobody to show. */
  let { members, class: className = '' }: { members: Member[]; class?: string } = $props();

  const people = $derived(uniquePeople(members));
</script>

{#if people.length}
  <ul class="flex flex-wrap gap-1 {className}" aria-label="Also here">
    {#each people as member (member.user.id)}
      <li
        class="flex size-7 items-center justify-center rounded-full text-[0.65rem] font-bold text-white"
        style:background-color={member.color}
        title={member.user.name}
      >
        <span aria-hidden="true">{member.user.initials}</span>
        <span class="sr-only">{member.user.name}</span>
      </li>
    {/each}
  </ul>
{/if}
