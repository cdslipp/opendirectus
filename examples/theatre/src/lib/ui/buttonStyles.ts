/**
 * The pressable recipe, copied from PAC's `@pac/ui` kit. The fragments own disjoint properties:
 * `buttonSizes` is padding and font size, `buttonVariants` is colour, `buttonBase` is neither.
 */
export const focusRing = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

export const buttonBase = `inline-flex shrink-0 items-center justify-center gap-1.5 frame eyebrow whitespace-nowrap transition-[color,background-color,border-color,opacity] ${focusRing} disabled:opacity-40`;

export type ButtonSize = 'sm' | 'md';

export const buttonSizes: Record<ButtonSize, string> = {
	sm: 'px-2 py-1 text-[11px]',
	md: 'px-4 py-2 text-sm',
};

export type ButtonVariant = 'primary' | 'secondary' | 'ghost';

export const buttonVariants: Record<ButtonVariant, string> = {
	primary: 'border-line bg-ink text-background hover:bg-ink/85',
	secondary: 'border-line bg-background text-ink hover:bg-surface',
	ghost: 'border-transparent text-ink-muted hover:border-line hover:text-ink',
};
