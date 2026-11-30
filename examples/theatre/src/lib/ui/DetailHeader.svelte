<script lang="ts">
  import type { Snippet } from 'svelte';
  import BackButton from './BackButton.svelte';
  import MetaRow from './MetaRow.svelte';

  /** The top of an entity's read page: title, a meta row, and whatever else the page puts under it. */
  let {
    title,
    meta = [],
    back,
    action,
    children,
  }: {
    title: string;
    meta?: (string | undefined | null)[];
    back?: { href: string; label: string };
    action?: Snippet;
    children?: Snippet;
  } = $props();
</script>

<header class="mb-6">
  {#if back}
    <BackButton href={back.href} label={back.label} />
  {/if}
  <div class="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
    <h1 class="page-title min-w-0 text-2xl sm:text-3xl">{title}</h1>
    {#if action}
      <div class="shrink-0">{@render action()}</div>
    {/if}
  </div>
  <MetaRow items={meta} class="mt-1" />
  {#if children}
    <div class="mt-3">{@render children()}</div>
  {/if}
</header>
