<script lang="ts">
  import type { Snippet } from 'svelte';

  /** The anchor layout for a bordered-list row (wrap in `ListRow`): the body, and optional trailing meta. */
  let { href, children, trailing }: { href: string; children: Snippet; trailing?: Snippet } = $props();
</script>

<a {href} class="flex items-stretch gap-3">
  <div class="min-w-0 flex-1 py-2.5 pl-3 pr-3">
    {@render children()}
  </div>
  {#if trailing}
    <div class="shrink-0 self-center pr-3 text-right">
      {@render trailing()}
    </div>
  {/if}
</a>
