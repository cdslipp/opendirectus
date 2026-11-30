<script lang="ts">
  import type { Snippet } from 'svelte';
  import BackButton from './BackButton.svelte';

  /** The title of an index or form page. Pass `action` conditionally, never with an `{#if}` inside it. */
  let {
    title,
    subtitle,
    back,
    action,
  }: { title: string; subtitle?: string; back?: { href: string; label: string }; action?: Snippet } = $props();
</script>

<div class="mb-6">
  {#if back}
    <BackButton href={back.href} label={back.label} />
  {/if}
  <div class="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
    <div class="min-w-0">
      <h1 class="page-title text-4xl sm:text-6xl">{title}</h1>
      {#if subtitle}
        <p class="mt-3 max-w-2xl text-lg text-ink-muted">{subtitle}</p>
      {/if}
    </div>
    {#if action}
      <div class="shrink-0">{@render action()}</div>
    {/if}
  </div>
</div>
