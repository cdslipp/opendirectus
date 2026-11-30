<script lang="ts">
  import { goto } from '$app/navigation';
  import { sync } from '$lib/sync.svelte';
  import { Button, Card, PageHeader } from '$lib/ui';

  let email = $state('');
  let password = $state('');
  let error: string | null = $state(null);
  let busy = $state(false);

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    busy = true;
    error = null;

    try {
      await sync.signIn(email, password);
      await goto('/');
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
    }
  }
</script>

<svelte:head>
  <title>Sign in · Theatre</title>
</svelte:head>

<PageHeader
  title="Sign in"
  subtitle="Members see draft shows and can edit them. One sign-in keeps working offline."
  back={{ href: '/', label: 'Back to shows' }}
/>

<Card class="max-w-md p-5">
  <form class="space-y-4" onsubmit={submit}>
    <div>
      <label class="form-label" for="email">Email</label>
      <input id="email" class="form-input" type="email" autocomplete="username" bind:value={email} required />
    </div>
    <div>
      <label class="form-label" for="password">Password</label>
      <input
        id="password"
        class="form-input"
        type="password"
        autocomplete="current-password"
        bind:value={password}
        required
      />
    </div>
    {#if error}<p class="text-sm text-earth" role="alert">{error}</p>{/if}
    <Button type="submit" variant="primary" disabled={busy}>{busy ? 'Signing in' : 'Sign in'}</Button>
  </form>
</Card>
