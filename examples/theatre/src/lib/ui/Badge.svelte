<script lang="ts">
  import type { Snippet } from 'svelte';

  type Tone = 'neutral' | 'muted' | 'accent' | 'warning';

  let { tone = 'neutral', children }: { tone?: Tone; children: Snippet } = $props();

  // `warning` keeps a fixed ochre fill in both modes, so its text stays on the dark end of the ramp.
  const tones: Record<Tone, string> = {
    neutral: 'border-line bg-background text-ink',
    muted: 'border-ink-muted bg-transparent text-ink-muted',
    accent: 'border-line bg-accent text-accent-fg',
    warning: 'border-line bg-[#e9c56f] text-gray-950',
  };
</script>

<span class="inline-flex items-center border px-2 py-0.5 text-xs eyebrow {tones[tone]}">
  {@render children()}
</span>
