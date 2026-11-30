import type { SqlDriver } from '@directus/local-first';
import type { People, Performances, ShowCredits, Shows, Venues } from './generated/schema';

/**
 * Every read the pages make, as plain SQL against the local database. Rows are typed with the
 * generated schema; booleans come back from SQLite as 0/1 and are turned back into booleans here.
 */

export type ShowSummary = Shows & {
	venue_name: string | null;
	venue_city: string | null;
	/** The first performance from now on, if any */
	next_performance: string | null;
};

export type ShowDetail = Shows & { venue_name: string | null };

export type Credit = ShowCredits & { person_name: string | null; person_pronouns: string | null };

export type CreditGroup = { department: string; credits: Credit[] };

export type Performance = Performances & { venue_name: string | null };

export type PersonCredit = ShowCredits & { show_title: string | null; show_status: string };

/** The current wall-clock time as Directus spells a `dateTime`: no zone, to the second. */
export function localNow(date = new Date()): string {
	const pad = (n: number) => String(n).padStart(2, '0');

	return (
		`${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
		`T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
	);
}

export async function listShows(db: SqlDriver, now = localNow()): Promise<ShowSummary[]> {
	return db.all<ShowSummary>(
		`SELECT s.*, v.name AS venue_name, v.city AS venue_city,
			(SELECT MIN(p.starts_at) FROM performances p WHERE p.show = s.id AND p.starts_at >= ?) AS next_performance
		FROM shows s LEFT JOIN venues v ON v.id = s.venue
		ORDER BY s.opening_date IS NULL, s.opening_date, s.title`,
		[now],
	);
}

export async function getShow(db: SqlDriver, id: string): Promise<ShowDetail | null> {
	const rows = await db.all<ShowDetail>(
		'SELECT s.*, v.name AS venue_name FROM shows s LEFT JOIN venues v ON v.id = s.venue WHERE s.id = ?',
		[id],
	);

	return rows[0] ?? null;
}

const DEPARTMENTS = ['Cast', 'Creative', 'Production'];

/** A show's credits, grouped by department (Cast, Creative, Production, then the rest), in billing order. */
export async function showCredits(db: SqlDriver, showId: string): Promise<CreditGroup[]> {
	const credits = await db.all<Credit>(
		`SELECT c.*, p.full_name AS person_name, p.pronouns AS person_pronouns
		FROM show_credits c LEFT JOIN people p ON p.id = c.person
		WHERE c.show = ?
		ORDER BY c.billing_order IS NULL, c.billing_order, p.full_name`,
		[showId],
	);

	const groups = new Map<string, Credit[]>();

	for (const credit of credits) {
		const department = credit.department ?? 'Other';
		groups.set(department, [...(groups.get(department) ?? []), credit]);
	}

	const rank = (department: string) => {
		const index = DEPARTMENTS.indexOf(department);
		return index === -1 ? DEPARTMENTS.length : index;
	};

	return [...groups]
		.map(([department, list]) => ({ department, credits: list }))
		.sort((a, b) => rank(a.department) - rank(b.department) || a.department.localeCompare(b.department));
}

/** A show's performances in date order; a performance's own venue overrides the show's. */
export async function showPerformances(db: SqlDriver, showId: string): Promise<Performance[]> {
	const rows = await db.all<Performance>(
		`SELECT p.*, COALESCE(pv.name, sv.name) AS venue_name
		FROM performances p
		LEFT JOIN shows s ON s.id = p.show
		LEFT JOIN venues pv ON pv.id = p.venue
		LEFT JOIN venues sv ON sv.id = s.venue
		WHERE p.show = ?
		ORDER BY p.starts_at`,
		[showId],
	);

	return rows.map((row) => ({ ...row, sold_out: Boolean(row.sold_out) }));
}

export async function listVenues(db: SqlDriver): Promise<Venues[]> {
	return db.all<Venues>('SELECT * FROM venues ORDER BY name');
}

export async function getVenue(db: SqlDriver, id: string): Promise<Venues | null> {
	return (await db.all<Venues>('SELECT * FROM venues WHERE id = ?', [id]))[0] ?? null;
}

/** Shows at a venue: its home venue, or the venue of any of its performances. */
export async function venueShows(db: SqlDriver, venueId: string): Promise<Shows[]> {
	return db.all<Shows>(
		`SELECT * FROM shows
		WHERE venue = ? OR id IN (SELECT show FROM performances WHERE venue = ?)
		ORDER BY opening_date IS NULL, opening_date, title`,
		[venueId, venueId],
	);
}

export async function listPeople(db: SqlDriver): Promise<People[]> {
	return db.all<People>('SELECT * FROM people ORDER BY full_name');
}

export async function getPerson(db: SqlDriver, id: string): Promise<People | null> {
	return (await db.all<People>('SELECT * FROM people WHERE id = ?', [id]))[0] ?? null;
}

/** A person's credits, with the show each belongs to, newest show first. */
export async function personCredits(db: SqlDriver, personId: string): Promise<PersonCredit[]> {
	return db.all<PersonCredit>(
		`SELECT c.*, s.title AS show_title, s.status AS show_status
		FROM show_credits c JOIN shows s ON s.id = c.show
		WHERE c.person = ?
		ORDER BY s.opening_date IS NULL, s.opening_date DESC, c.billing_order`,
		[personId],
	);
}

/** Writes queued locally that have yet to reach the server. */
export async function pendingWrites(db: SqlDriver): Promise<number> {
	const tables = await db.all("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_outbox'");

	if (tables.length === 0) return 0;

	const rows = await db.all<{ count: number }>(`SELECT COUNT(*) AS count FROM "_outbox" WHERE status = 'pending'`);
	return rows[0]?.count ?? 0;
}
