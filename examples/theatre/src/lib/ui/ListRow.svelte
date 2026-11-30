<script lang="ts">
  import type { Snippet } from 'svelte';

  let { children }: { children: Snippet } = $props();
</script>

<li class="bordered-list-item bg-surface">
  {@render children()}
</li>
