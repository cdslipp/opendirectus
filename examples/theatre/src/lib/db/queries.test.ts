import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { hashSchema, migrate, projectSchema, type SqlDriver, toRow } from '@directus/local-first';
import { beforeEach, describe, expect, test } from 'vitest';
import snapshot from '../../../directus/snapshot.json';
import * as queries from './queries';

// The schema the backend is set up from, so the tests need no running Directus.
const { schema } = projectSchema(snapshot as unknown as Parameters<typeof projectSchema>[0], 'app');

let db: SqlDriver;

/** Insert an API-shaped item the way a pull stores it. */
async function seed(collection: string, item: Record<string, unknown>) {
	const row = toRow(schema.collections.find((entry) => entry.collection === collection)!, item);
	const columns = Object.keys(row);

	await db.exec(
		`INSERT INTO "${collection}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
		Object.values(row),
	);
}

beforeEach(async () => {
	const database = new DatabaseSync(':memory:');

	db = {
		async exec(sql, params = []) {
			database.prepare(sql).run(...(params as SQLInputValue[]));
		},
		async all<T>(sql: string, params: unknown[] = []) {
			return database.prepare(sql).all(...(params as SQLInputValue[])) as T[];
		},
	};

	await migrate(db, schema, await hashSchema(schema));

	await seed('venues', { id: 'v1', name: 'Grand', slug: 'grand', city: 'Halifax', capacity: 500 });
	await seed('venues', { id: 'v2', name: 'Annex', slug: 'annex', city: 'Halifax', capacity: 80 });
	await seed('people', { id: 'p1', full_name: 'Ada Lane', slug: 'ada', pronouns: 'she/her' });
	await seed('people', { id: 'p2', full_name: 'Ben Ode', slug: 'ben' });
	await seed('people', { id: 'p3', full_name: 'Cy Moss', slug: 'cy' });

	await seed('shows', {
		id: 's1',
		title: 'Hamlet',
		slug: 'hamlet',
		status: 'published',
		opening_date: '2026-12-01',
		closing_date: '2026-12-20',
		venue: 'v1',
	});

	await seed('shows', { id: 's2', title: 'Draft Play', slug: 'draft', status: 'draft', opening_date: '2027-02-01' });

	await seed('show_credits', { id: 'c1', show: 's1', person: 'p2', role: 'Director', department: 'Creative' });

	await seed('show_credits', {
		id: 'c2',
		show: 's1',
		person: 'p3',
		role: 'Horatio',
		department: 'Cast',
		billing_order: 2,
	});

	await seed('show_credits', {
		id: 'c3',
		show: 's1',
		person: 'p1',
		role: 'Hamlet',
		department: 'Cast',
		billing_order: 1,
	});

	await seed('show_credits', { id: 'c4', show: 's2', person: 'p1', role: 'Writer', department: 'Creative' });
	await seed('performances', { id: 'e1', show: 's1', starts_at: '2026-12-01T19:30:00', sold_out: true });
	await seed('performances', { id: 'e2', show: 's1', starts_at: '2026-12-02T19:30:00', sold_out: false });

	await seed('performances', {
		id: 'e3',
		show: 's2',
		starts_at: '2027-02-01T14:00:00',
		venue: 'v2',
		sold_out: false,
	});
});

describe('listShows', () => {
	test('lists shows by opening date with their venue and next performance', async () => {
		const shows = await queries.listShows(db, '2026-12-01T20:00:00');

		expect(shows.map((show) => show.title)).toEqual(['Hamlet', 'Draft Play']);
		expect(shows[0]).toMatchObject({ venue_name: 'Grand', venue_city: 'Halifax' });
		expect(shows[0]!.next_performance).toBe('2026-12-02T19:30:00');
		expect(shows[1]!.venue_name).toBeNull();
	});
});

describe('getShow', () => {
	test('returns the show with its venue name, or null', async () => {
		expect(await queries.getShow(db, 's1')).toMatchObject({ title: 'Hamlet', venue_name: 'Grand' });
		expect(await queries.getShow(db, 'missing')).toBeNull();
	});
});

describe('showCredits', () => {
	test('groups credits by department in billing order', async () => {
		const groups = await queries.showCredits(db, 's1');

		expect(groups.map((group) => group.department)).toEqual(['Cast', 'Creative']);
		expect(groups[0]!.credits.map((credit) => credit.person_name)).toEqual(['Ada Lane', 'Cy Moss']);
		expect(groups[1]!.credits[0]).toMatchObject({ role: 'Director', person_name: 'Ben Ode' });
	});
});

describe('showPerformances', () => {
	test('lists performances in order with booleans and the venue override', async () => {
		const hamlet = await queries.showPerformances(db, 's1');

		expect(hamlet.map((performance) => performance.sold_out)).toEqual([true, false]);
		expect(hamlet[0]!.venue_name).toBe('Grand');
		expect((await queries.showPerformances(db, 's2'))[0]!.venue_name).toBe('Annex');
	});
});

describe('venues', () => {
	test('lists venues by name and finds the shows at one', async () => {
		expect((await queries.listVenues(db)).map((venue) => venue.name)).toEqual(['Annex', 'Grand']);
		expect((await queries.getVenue(db, 'v2'))!.capacity).toBe(80);
		expect((await queries.venueShows(db, 'v2')).map((show) => show.title)).toEqual(['Draft Play']);
		expect((await queries.venueShows(db, 'v1')).map((show) => show.title)).toEqual(['Hamlet']);
	});
});

describe('people', () => {
	test('lists people by name and their credits, newest show first', async () => {
		expect((await queries.listPeople(db)).map((person) => person.full_name)).toEqual([
			'Ada Lane',
			'Ben Ode',
			'Cy Moss',
		]);

		expect((await queries.getPerson(db, 'p1'))!.pronouns).toBe('she/her');

		expect((await queries.personCredits(db, 'p1')).map((credit) => [credit.show_title, credit.role])).toEqual([
			['Draft Play', 'Writer'],
			['Hamlet', 'Hamlet'],
		]);
	});
});

describe('pendingWrites', () => {
	test('is zero before the outbox exists', async () => {
		expect(await queries.pendingWrites(db)).toBe(0);
	});
});

describe('localNow', () => {
	test('spells a zoneless dateTime', () => {
		expect(queries.localNow(new Date(2026, 0, 2, 3, 4, 5))).toBe('2026-01-02T03:04:05');
	});
});
