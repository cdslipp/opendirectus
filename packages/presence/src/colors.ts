/**
 * The colour names Directus hands out to the members of a room (`COLORS` in `@directus/types`), as CSS
 * colours. Each is dark enough to carry white text.
 */
export const PRESENCE_COLORS = {
	purple: '#9333ea',
	pink: '#db2777',
	blue: '#2563eb',
	green: '#15803d',
	yellow: '#a16207',
	orange: '#c2410c',
	red: '#dc2626',
} as const;

export type PresenceColor = keyof typeof PRESENCE_COLORS;
