<script lang="ts">
  import { onMount } from 'svelte';
  import { focusRing } from './buttonStyles';

  /** The light/dark switch: reads its state off <html>, which app.html set before first paint. */
  let darkMode = $state(false);

  onMount(() => {
    darkMode = document.documentElement.classList.contains('dark');
  });

  function toggle() {
    darkMode = !darkMode;
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('theme', darkMode ? 'dark' : 'light');
  }
</script>

<button
  type="button"
  onclick={toggle}
  class="p-2 text-ink-muted transition-colors hover:bg-surface hover:text-ink {focusRing}"
  aria-label="Dark mode"
  aria-pressed={darkMode}
  title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
>
  <svg class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24" aria-hidden="true">
    {#if darkMode}
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z"
      />
    {:else}
      <path
        stroke-linecap="round"
        stroke-linejoin="round"
        d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z"
      />
    {/if}
  </svg>
</button>
