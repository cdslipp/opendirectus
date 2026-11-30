/**
 * Dates as Directus stores them here: `date` is `YYYY-MM-DD`, `dateTime` is a zoneless wall-clock
 * time. Both are read as local time, so a performance at 19:30 shows as 19:30 wherever you are.
 */
function parse(value: string): Date {
	const [y, m, d, hh = 0, mm = 0] = value.split(/[-T:]/).map(Number);
	return new Date(y!, m! - 1, d!, hh, mm);
}

const day = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const dayTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

export function formatDate(value: string | null): string | null {
	return value ? day.format(parse(value)) : null;
}

export function formatDateTime(value: string | null): string | null {
	return value ? dayTime.format(parse(value)) : null;
}

export function formatDateRange(from: string | null, to: string | null): string | null {
	if (from && to && from !== to) return day.formatRange(parse(from), parse(to));
	return formatDate(from ?? to);
}
