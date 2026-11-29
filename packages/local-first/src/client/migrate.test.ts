import { beforeEach, describe, expect, test } from 'vitest';
import { hashSchema } from '../hash.js';
import { collection, field, schema } from '../test-utils/local-schema.js';
import { createMemoryDriver } from '../test-utils/node-sqlite-driver.js';
import type { LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { migrate } from './migrate.js';

const title = field('title');

const initial = schema(collection('articles', [title]), collection('authors'));

let db: SqlDriver;

beforeEach(() => {
	db = createMemoryDriver();
});

async function apply(next: LocalSchema) {
	return migrate(db, next, await hashSchema(next));
}

/** Apply the initial schema, then give both tables a row and a cursor. */
async function install() {
	await apply(initial);
	await db.exec(`INSERT INTO articles (id, title) VALUES (1, 'Hello')`);
	await db.exec('INSERT INTO authors (id) VALUES (1)');
	await db.exec(`INSERT INTO _meta (key, value) VALUES ('cursor:articles', '7'), ('cursor:authors', '3')`);
}

async function rows(table: string) {
	return db.all(`SELECT * FROM "${table}"`);
}

async function meta(): Promise<Record<string, string>> {
	const entries = await db.all<{ key: string; value: string }>('SELECT key, value FROM _meta');

	return Object.fromEntries(entries.map((entry) => [entry.key, entry.value]));
}

async function tables(): Promise<string[]> {
	const entries = await db.all<{ name: string }>(`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`);

	return entries.map((entry) => entry.name);
}

describe('migrate', () => {
	test('creates the tables on a fresh install and records the schema', async () => {
		const report = await apply(initial);

		expect(report).toEqual({
			changed: true,
			steps: [
				{ kind: 'create_table', collection: 'articles' },
				{ kind: 'create_table', collection: 'authors' },
			],
			resync: ['articles', 'authors'],
		});

		expect(await tables()).toEqual(['_meta', 'articles', 'authors']);

		const stored = await meta();
		expect(stored['schema_hash']).toBe(await hashSchema(initial));
		expect(JSON.parse(stored['schema']!)).toEqual(initial);
	});

	test('does nothing when the hash is unchanged', async () => {
		await install();
		const before = await meta();

		expect(await apply(initial)).toEqual({ changed: false, steps: [], resync: [] });
		expect(await meta()).toEqual(before);
		expect(await rows('articles')).toEqual([{ id: 1, title: 'Hello' }]);
	});

	test('keeps rows through an additive change and resets the cursor of that collection', async () => {
		await install();

		const next = schema(
			collection('articles', [
				title,
				field('body'),
				field('status', { nullable: false, default: 'draft' }),
				field('author', { type: 'integer', references: { collection: 'authors', field: 'id' } }),
			]),
			collection('authors'),
		);

		const report = await apply(next);

		expect(report.steps.map((step) => step.kind)).toEqual(['add_column', 'add_column', 'add_column']);
		expect(report.resync).toEqual(['articles']);
		expect(await rows('articles')).toEqual([{ id: 1, title: 'Hello', body: null, status: 'draft', author: null }]);
		expect(await meta()).not.toHaveProperty(['cursor:articles']);
		expect(await meta()).toMatchObject({ 'cursor:authors': '3', schema_hash: await hashSchema(next) });
	});

	test('drops the rows and resets the cursor of a recreated table only', async () => {
		await install();

		const report = await apply(schema(collection('articles'), collection('authors')));

		expect(report.steps).toEqual([
			{ kind: 'recreate_table', collection: 'articles', reason: 'field "title" was removed' },
		]);

		expect(report.resync).toEqual(['articles']);
		expect(await rows('articles')).toEqual([]);
		expect(await db.all(`SELECT name FROM pragma_table_info('articles')`)).toEqual([{ name: 'id' }]);
		expect(await rows('authors')).toEqual([{ id: 1 }]);
		expect(await meta()).not.toHaveProperty(['cursor:articles']);
		expect(await meta()).toHaveProperty(['cursor:authors'], '3');
	});

	test('drops the table and cursor of a removed collection', async () => {
		await install();

		const report = await apply(schema(collection('articles', [title])));

		expect(report).toEqual({ changed: true, steps: [{ kind: 'drop_table', collection: 'authors' }], resync: [] });
		expect(await tables()).toEqual(['_meta', 'articles']);
		expect(await meta()).not.toHaveProperty(['cursor:authors']);
		expect(await meta()).toHaveProperty(['cursor:articles'], '7');
	});

	test('keeps the new table when a collection is renamed only by case', async () => {
		await apply(schema(collection('articles')));

		await apply(schema(collection('Articles')));

		expect(await tables()).toEqual(['Articles', '_meta']);
	});

	test('leaves the outbox alone through every kind of migration', async () => {
		await db.exec('CREATE TABLE _outbox (id INTEGER PRIMARY KEY, payload TEXT)');
		await db.exec(`INSERT INTO _outbox (id, payload) VALUES (1, 'pending')`);

		await install();
		await apply(schema(collection('articles', [title, field('body')]), collection('authors')));
		await apply(schema(collection('articles'), collection('authors')));
		await apply(schema());

		expect(await tables()).toEqual(['_meta', '_outbox']);
		expect(await rows('_outbox')).toEqual([{ id: 1, payload: 'pending' }]);
	});

	test('refuses a collection with a reserved name', async () => {
		await db.exec('CREATE TABLE _outbox (id INTEGER PRIMARY KEY)');

		await expect(apply(schema(collection('_outbox')))).rejects.toThrow(/reserved/);
		expect(await meta()).toEqual({});
	});

	test('rolls everything back when a statement fails', async () => {
		await install();
		const before = await meta();

		// `articles` is recreated first, then SQLite rejects the duplicate column in `broken`.
		const next = schema(collection('articles'), collection('broken', [field('name'), field('NAME')]));

		await expect(apply(next)).rejects.toThrow(/duplicate column name/);

		expect(await tables()).toEqual(['_meta', 'articles', 'authors']);
		expect(await rows('articles')).toEqual([{ id: 1, title: 'Hello' }]);
		expect(await rows('authors')).toEqual([{ id: 1 }]);
		expect(await meta()).toEqual(before);

		// The transaction is closed, so the database can still be migrated.
		await expect(apply(schema(collection('articles')))).resolves.toMatchObject({ changed: true });
	});
});

describe('foreign keys', () => {
	test('are declared but not enforced, so a row may arrive before its parent', async () => {
		const author = field('author', { type: 'integer', references: { collection: 'authors', field: 'id' } });
		await apply(schema(collection('articles', [author]), collection('authors')));

		// node:sqlite enforces foreign keys by default; migrate turns that off
		await db.exec('INSERT INTO articles (id, author) VALUES (1, 42)');

		expect(await db.all('SELECT author FROM articles')).toEqual([{ author: 42 }]);
	});
});
