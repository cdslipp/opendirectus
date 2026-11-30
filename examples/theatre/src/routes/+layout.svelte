<script lang="ts">
  import './layout.css';
  import { onMount, type Snippet } from 'svelte';
  import { page } from '$app/state';
  import FailedWrites from '$lib/FailedWrites.svelte';
  import { connectPresence } from '$lib/presence.svelte';
  import SyncStatus from '$lib/SyncStatus.svelte';
  import { sync } from '$lib/sync.svelte';
  import { Button, DarkModeToggle } from '$lib/ui';

  let { children }: { children: Snippet } = $props();

  onMount(() => sync.start());

  // The session is re-read after every sync; the socket only follows who is signed in.
  const email = $derived(sync.session?.email);

  $effect(() => {
    if (email) return connectPresence();
  });

  const nav = [
    { href: '/', label: 'Shows', match: ['/', '/shows'] },
    { href: '/venues', label: 'Venues', match: ['/venues'] },
    { href: '/people', label: 'People', match: ['/people'] },
  ];

  function active(match: string[]) {
    const path = page.url.pathname;
    return match.some((prefix) => (prefix === '/' ? path === '/' : path.startsWith(prefix)));
  }
</script>

<svelte:head>
  <title>Theatre</title>
</svelte:head>

<div class="dense min-h-screen bg-background font-sans text-ink">
  <header class="frame-b border-line">
    <div class="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3">
      <a href="/" class="font-display text-2xl font-black tracking-tight">Theatre</a>
      <nav aria-label="Main">
        <ul class="flex gap-4">
          {#each nav as item (item.href)}
            <li>
              <a
                href={item.href}
                class="text-xs eyebrow {active(item.match)
                  ? 'text-ink underline underline-offset-4'
                  : 'text-ink-muted hover:text-ink'}"
                aria-current={active(item.match) ? 'page' : undefined}
              >
                {item.label}
              </a>
            </li>
          {/each}
        </ul>
      </nav>
      <div class="flex items-center gap-3">
        <SyncStatus />
        {#if sync.session}
          <Button size="sm" variant="ghost" onclick={() => sync.signOut()}>Sign out</Button>
        {:else}
          <Button size="sm" href="/sign-in">Sign in</Button>
        {/if}
        <DarkModeToggle />
      </div>
    </div>
  </header>

  <main class="mx-auto max-w-4xl px-4 py-8">
    {#if sync.storage?.kind === 'memory'}
      <p class="mb-6 frame border-line bg-surface p-3 text-sm" role="note">
        This browser can't keep the database (OPFS is unavailable or another tab has it open), so it lives in memory and
        is fetched again on every visit.
      </p>
    {/if}
    {#if sync.error}
      <p class="mb-6 frame border-line bg-surface p-3 text-sm text-earth" role="alert">{sync.error}</p>
    {/if}
    <FailedWrites />
    {@render children()}
  </main>
</div>
