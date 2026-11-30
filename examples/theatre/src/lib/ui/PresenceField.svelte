<script lang="ts">
  import type { Snippet } from 'svelte';
  import { inField } from '$lib/people';
  import type { LiveRoom } from '$lib/presence.svelte';
  import PresenceBadges from './PresenceBadges.svelte';

  /**
   * Wraps one input or textarea: reports when you're in it, and when someone else is, outlines it in
   * their colour with their initials underneath.
   */
  let { room, field, children }: { room: LiveRoom; field: string; children: Snippet } = $props();

  const holders = $derived(inField(room.members, field));

  let focused = false;

  function enter() {
    focused = true;
    room.focus(field);
  }

  function leave() {
    focused = false;
    room.blur();
  }

  // A field taken off the page while you're in it doesn't always say so.
  $effect(() => () => {
    if (focused) leave();
  });
</script>

<div class:held={holders.length > 0} style:--presence={holders[0]?.color} onfocusin={enter} onfocusout={leave}>
  {@render children()}
  <PresenceBadges members={holders} class="mt-1.5" />
</div>

<style>
  /* Unlayered, so it wins over the input's own `outline-none`. */
  .held > :global(:is(input, textarea)) {
    outline: 2px solid var(--presence);
  }
</style>
