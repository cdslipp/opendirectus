<script lang="ts">
  import type { Snippet } from 'svelte';

  /** A bordered content surface. The caller owns padding so lists can sit flush to the frame. */
  let { class: klass = '', children }: { class?: string; children: Snippet } = $props();
</script>

<section class="frame border-line bg-surface [border-radius:var(--control-radius)] {klass}">
  {@render children()}
</section>
