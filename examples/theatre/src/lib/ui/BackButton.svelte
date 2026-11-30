<script lang="ts">
  import Button from './Button.svelte';

  /** "Back to the index", above a page title. The arrow is an icon so it stays out of the accessible name. */
  let { href, label }: { href: string; label: string } = $props();
</script>

<div class="mb-3">
  <Button {href} variant="ghost" size="sm">
    <svg class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
      <path stroke-linecap="round" stroke-linejoin="round" d="M10.5 19.5L3 12m0 0l7.5-7.5M3 12h18" />
    </svg>
    {label}
  </Button>
</div>
