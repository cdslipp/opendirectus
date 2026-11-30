<script lang="ts">
  import type { ShowDetail } from '$lib/db/queries';
  import { sync } from '$lib/sync.svelte';
  import { Button } from '$lib/ui';

  /** Edit a show's title and description, locally at once, then pushed. */
  let { show, ondone }: { show: ShowDetail; ondone: () => void } = $props();

  // Seeded once from the row being edited; a pull while editing doesn't overwrite the form.
  // svelte-ignore state_referenced_locally
  let title = $state(show.title ?? '');
  // svelte-ignore state_referenced_locally
  let description = $state(show.description ?? '');

  async function save(event: SubmitEvent) {
    event.preventDefault();
    await sync.write('shows', 'update', show.id, { title, description: description || null });
    ondone();
  }
</script>

<form class="mb-8 space-y-4 frame border-line bg-surface p-4" onsubmit={save}>
  <div>
    <label class="form-label" for="show-title">Title</label>
    <input id="show-title" class="form-input" bind:value={title} required />
  </div>
  <div>
    <label class="form-label" for="show-description">Description</label>
    <textarea id="show-description" class="form-input" rows="5" bind:value={description}></textarea>
  </div>
  <div class="flex gap-2">
    <Button type="submit" variant="primary">Save</Button>
    <Button variant="ghost" onclick={ondone}>Cancel</Button>
  </div>
</form>
