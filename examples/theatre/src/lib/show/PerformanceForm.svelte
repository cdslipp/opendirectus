<script lang="ts">
  import type { LiveRoom } from '$lib/presence.svelte';
  import { sync } from '$lib/sync.svelte';
  import { Button, PresenceField } from '$lib/ui';

  /** Add a performance to a show. The key is made here, so the row exists before the server sees it. */
  // `room` is the show's. A new performance has no room of its own, and Directus only takes focus on a
  // field of the room's collection, so this form reports the show's `performances` field.
  let { showId, room }: { showId: string; room: LiveRoom } = $props();

  let startsAt = $state('');
  let soldOut = $state(false);
  let notes = $state('');

  async function add(event: SubmitEvent) {
    event.preventDefault();

    await sync.write('performances', 'create', crypto.randomUUID(), {
      show: showId,
      // datetime-local gives minutes; Directus spells a dateTime to the second.
      starts_at: `${startsAt}:00`,
      sold_out: soldOut,
      notes: notes || null,
    });

    startsAt = '';
    soldOut = false;
    notes = '';
  }
</script>

<form class="mt-4 grid gap-4 frame border-line bg-surface p-4 sm:grid-cols-2" onsubmit={add}>
  <div>
    <label class="form-label" for="performance-starts">Starts at</label>
    <input id="performance-starts" class="form-input" type="datetime-local" bind:value={startsAt} required />
  </div>
  <div>
    <label class="form-label" for="performance-notes">Notes</label>
    <PresenceField {room} field="performances">
      <input id="performance-notes" class="form-input" bind:value={notes} />
    </PresenceField>
  </div>
  <label class="flex items-center gap-2 text-sm">
    <input type="checkbox" bind:checked={soldOut} />
    Sold out
  </label>
  <div class="sm:text-right">
    <Button type="submit" variant="primary">Add performance</Button>
  </div>
</form>
