<script lang="ts">
  /** A thin row of dot-separated facts. Empty items drop out. */
  let { items, class: klass = '' }: { items: (string | undefined | null)[]; class?: string } = $props();

  const parts = $derived(items.filter((item): item is string => Boolean(item)));
</script>

{#if parts.length}
  <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-ink-muted {klass}">
    {#each parts as part, i (i)}
      {#if i > 0}<span aria-hidden="true">·</span>{/if}
      <span>{part}</span>
    {/each}
  </p>
{/if}
