<script lang="ts">
  import type { Snippet } from 'svelte';
  import { buttonBase, buttonSizes, buttonVariants, type ButtonSize, type ButtonVariant } from './buttonStyles';

  /** The standard control: an anchor when given `href`, otherwise a button. */
  let {
    variant = 'secondary',
    size = 'md',
    href,
    type = 'button',
    disabled,
    ariaLabel,
    onclick,
    children,
  }: {
    variant?: ButtonVariant;
    size?: ButtonSize;
    href?: string;
    type?: 'button' | 'submit';
    disabled?: boolean;
    ariaLabel?: string;
    onclick?: (event: MouseEvent) => void;
    children: Snippet;
  } = $props();

  const cls = $derived(`${buttonBase} ${buttonSizes[size]} ${buttonVariants[variant]}`);
</script>

{#if href}
  <a {href} class={cls} aria-label={ariaLabel}>{@render children()}</a>
{:else}
  <button {type} class={cls} {disabled} {onclick} aria-label={ariaLabel}>{@render children()}</button>
{/if}
