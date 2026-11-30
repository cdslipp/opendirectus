import { beforeEach, describe, expect, test } from 'vitest';
import { hashSchema } from '../hash.js';
import { createFakeServer, type FakeServer } from '../test-utils/fake-server.js';
import { collection, field, schema } from '../test-utils/local-schema.js';
import { createMemoryDriver } from '../test-utils/node-sqlite-driver.js';
import type { LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { migrate } from './migrate.js';
import { toRow } from './rows.js';
import { createSync, type SyncOptions } from './sync.js';

const local = schema(
	collection('articles', [field('title'), field('published', { type: 'boolean' }), field('tags', { type: 'csv' })]),
	collection('authors', [field('name')]),
);

let db: SqlDriver;
let server: FakeServer;

beforeEach(async () => {
	db = createMemoryDriver();
	await migrate(db, local, await hashSchema(local));

	server = createFakeServer(await hashSchema(local));

	for (const id of [1, 2, 3, 4, 5]) {
		server.write('articles', { id, title: `Article ${id}`, published: id === 1, tags: ['a'] });
	}

	server.write('authors', { id: 1, name: 'Ada' });
});

function sync(options: Partial<SyncOptions> = {}) {
	return createSync({
		db,
		schema: local,
		url: 'https://cms.test',
		token: () => 'secret',
		fetch: server.fetch,
		pageSize: 2,
		...options,
	});
}

async function rows(table: string) {
	return db.all(`SELECT * FROM "${table}" ORDER BY id`);
}

async function titles() {
	return (await rows('articles')).map((row) => row['title']);
}

async function meta(): Promise<Record<string, string>> {
	const entries = await db.all<{ key: string; value: string }>('SELECT key, value FROM _meta');

	return Object.fromEntries(entries.map((entry) => [entry.key, entry.value]));
}

describe('toRow', () => {
	const typed = collection('things', [
		field('flag', { type: 'boolean' }),
		field('off', { type: 'boolean' }),
		field('data', { type: 'json' }),
		field('text_data', { type: 'json' }),
		field('tags', { type: 'csv' }),
		field('shape', { type: 'geometry' }),
		field('point', { type: 'geometry.Point' }),
		field('price', { type: 'decimal' }),
		field('count', { type: 'integer' }),
	]);

	test('converts booleans to 0/1 and structured values to JSON text', () => {
		const point = { type: 'Point', coordinates: [1, 2] };

		expect(
			toRow(typed, {
				id: 7,
				flag: true,
				off: false,
				data: { a: [1] },
				text_data: 'hello',
				tags: ['x', 'y'],
				shape: point,
				point,
				price: '1.50',
				count: 0,
			}),
		).toEqual({
			id: 7,
			flag: 1,
			off: 0,
			data: '{"a":[1]}',
			text_data: '"hello"',
			tags: '["x","y"]',
			shape: JSON.stringify(point),
			point: JSON.stringify(point),
			price: '1.50',
			count: 0,
		});
	});

	test('fills missing and null fields with NULL and drops unknown ones', () => {
		const row = toRow(typed, { id: 7, flag: null, data: null, secret: 'x' });

		expect(Object.keys(row)).toEqual(typed.fields.map((entry) => entry.field));
		expect(row).toMatchObject({ id: 7, flag: null, off: null, data: null, tags: null, count: null });
	});
});

describe('initial sync', () => {
	test('pages every collection by primary key and stores the head as its cursor', async () => {
		const report = await sync().pull();

		expect(report).toEqual({
			initial: ['articles', 'authors'],
			changes: 0,
			deletes: 0,
			resynced: false,
			schemaChanged: false,
		});

		expect(await titles()).toEqual(['Article 1', 'Article 2', 'Article 3', 'Article 4', 'Article 5']);
		expect((await rows('articles'))[0]).toEqual({ id: 1, title: 'Article 1', published: 1, tags: '["a"]' });
		expect(await rows('authors')).toEqual([{ id: 1, name: 'Ada' }]);

		expect(await meta()).toMatchObject({
			'cursor:articles': '6',
			'cursor:authors': '6',
			permissions_hash: 'permissions-1',
			server_schema_hash: await hashSchema(local),
			schema_hash: await hashSchema(local),
		});

		const page = '/local-first/app/rows/articles?limit=2';

		expect(server.requests).toEqual([
			'/local-first/app/changes',
			page,
			`${page}&after=cursor-1`,
			`${page}&after=cursor-2`,
			'/local-first/app/rows/authors?limit=2',
			'/local-first/app/changes?since=6&limit=2',
		]);
	});

	test('syncs only the collections without a cursor, then pulls from the lowest one', async () => {
		await sync().pull();
		await db.exec(`DELETE FROM _meta WHERE key = 'cursor:authors'`);
		server.write('articles', { id: 1, title: 'Edited' });
		server.requests.length = 0;

		const report = await sync().pull();

		expect(report).toMatchObject({ initial: ['authors'], changes: 1 });
		expect(server.requests.at(-1)).toBe('/local-first/app/changes?since=6&limit=2');
		expect(await meta()).toMatchObject({ 'cursor:articles': '7', 'cursor:authors': '7' });
	});

	test('delivers a write made during paging with the following changes pull', async () => {
		server.onRequest = (path) => {
			// The first page, with rows 1 and 2, has been read when the second one is asked for.
			if (path.includes('after=cursor-1')) {
				server.write('articles', { id: 1, title: 'Edited while paging' });
				server.remove('articles', 2);
				server.onRequest = undefined;
			}
		};

		const report = await sync().pull();

		expect(report).toMatchObject({ changes: 2, deletes: 1 });
		expect(await titles()).toEqual(['Edited while paging', 'Article 3', 'Article 4', 'Article 5']);
		expect(await meta()).toMatchObject({ 'cursor:articles': '8' });
	});

	test('removes local rows the server no longer serves', async () => {
		await sync().pull();
		server.remove('articles', 3);
		await db.exec(`DELETE FROM _meta WHERE key LIKE 'cursor:%'`);

		await sync().pull();

		expect(await titles()).toEqual(['Article 1', 'Article 2', 'Article 4', 'Article 5']);
	});

	test('stores no cursor for a collection that failed, and starts it again', async () => {
		server.onRequest = (path) => {
			if (path.includes('after=cursor-1')) throw new Error('offline');
		};

		await expect(sync().pull()).rejects.toThrow('offline');
		expect(await meta()).not.toHaveProperty(['cursor:articles']);

		server.onRequest = undefined;

		await expect(sync().pull()).resolves.toMatchObject({ initial: ['articles', 'authors'] });
		expect(await rows('articles')).toHaveLength(5);
	});

	test('pages a uuid-keyed collection, past a page of hidden rows and a delete', async () => {
		const id = field('id', { type: 'uuid', nullable: false, primary: true });
		const notes = { ...collection('notes'), fields: [id, field('title')] };
		const next: LocalSchema = schema(notes);
		await migrate(db, next, await hashSchema(next));
		server.schemaHash = await hashSchema(next);

		const keys = ['0a', '1b', '2c', '3d', '9e', 'a0', 'f1'].map(
			(prefix) => `${prefix}000000-0000-4000-8000-000000000000`,
		);

		// Written out of key order
		for (const index of [4, 0, 6, 2, 1, 5, 3]) server.write('notes', { id: keys[index]!, title: `Note ${index}` });

		// The whole second page is hidden
		server.hide('notes', keys[2]!);
		server.hide('notes', keys[3]!);

		// A row already served is deleted: no unchanged row may be skipped because of it
		server.onRequest = (path) => {
			if (path.includes('after=cursor-1')) {
				server.remove('notes', keys[0]!);
				server.onRequest = undefined;
			}
		};

		const report = await sync({ schema: next }).pull();

		expect(report).toMatchObject({ initial: ['notes'], deletes: 1 });

		expect((await rows('notes')).map((row) => row['title'])).toEqual(['Note 1', 'Note 4', 'Note 5', 'Note 6']);

		const page = '/local-first/app/rows/notes?limit=2';

		expect(server.requests.filter((path) => path.includes('/rows/'))).toEqual([
			page,
			`${page}&after=cursor-1`,
			`${page}&after=cursor-2`,
			`${page}&after=cursor-3`,
		]);
	});

	test('reads a singleton, with or without its row', async () => {
		const settings = { ...collection('settings', [field('name')]), singleton: true };
		const next: LocalSchema = schema(settings);
		await migrate(db, next, await hashSchema(next));
		server.schemaHash = await hashSchema(next);

		await sync({ schema: next }).pull();
		expect(await rows('settings')).toEqual([]);

		server.write('settings', { id: 1, name: 'Site' });
		await db.exec(`DELETE FROM _meta WHERE key LIKE 'cursor:%'`);

		await sync({ schema: next, pageSize: 1 }).pull();
		expect(await rows('settings')).toEqual([{ id: 1, name: 'Site' }]);
	});
});

describe('incremental pull', () => {
	beforeEach(async () => {
		await sync().pull();
		server.requests.length = 0;
	});

	test('applies upserts and deletes', async () => {
		server.write('articles', { id: 2, title: 'Edited', published: true, tags: null });
		server.write('articles', { id: 6, title: 'New' });
		server.remove('articles', 3);

		const report = await sync().pull();

		expect(report).toEqual({ initial: [], changes: 3, deletes: 1, resynced: false, schemaChanged: false });
		expect(await titles()).toEqual(['Article 1', 'Edited', 'Article 4', 'Article 5', 'New']);
		expect((await rows('articles'))[1]).toEqual({ id: 2, title: 'Edited', published: 1, tags: null });

		expect(server.requests).toEqual([
			'/local-first/app/changes?since=6&limit=2',
			'/local-first/app/changes?since=8&limit=2',
		]);

		expect(await meta()).toMatchObject({ 'cursor:articles': '9', 'cursor:authors': '9' });
	});

	test('never moves a cursor backwards', async () => {
		await db.exec(`UPDATE _meta SET value = '100' WHERE key = 'cursor:authors'`);
		server.write('articles', { id: 1, title: 'Edited' });

		await sync().pull();

		expect(await meta()).toMatchObject({ 'cursor:articles': '7', 'cursor:authors': '100' });
	});

	test('ignores unknown collections and unknown fields', async () => {
		server.write('comments', { id: 1, body: 'Not synced' });
		server.write('authors', { id: 1, name: 'Grace', email: 'not synced' });

		const report = await sync().pull();

		expect(report).toMatchObject({ changes: 1, deletes: 0 });
		expect(await rows('authors')).toEqual([{ id: 1, name: 'Grace' }]);
		expect(await meta()).toMatchObject({ 'cursor:articles': '8', 'cursor:authors': '8' });
	});

	test('gives the same result when a page is replayed', async () => {
		server.write('articles', { id: 2, title: 'Edited' });
		server.remove('articles', 3);
		await sync().pull();
		const after = await rows('articles');

		await db.exec(`UPDATE _meta SET value = '6' WHERE key LIKE 'cursor:%'`);
		const report = await sync().pull();

		expect(report).toMatchObject({ changes: 2, deletes: 1 });
		expect(await rows('articles')).toEqual(after);
	});

	test('rolls a page back when a row cannot be stored', async () => {
		server.write('articles', { id: 2, title: 'Edited' });
		server.write('articles', { id: 'not a number', title: 'Broken' });

		await expect(sync().pull()).rejects.toThrow(/datatype mismatch/);

		expect((await titles())[1]).toBe('Article 2');
		expect(await meta()).toMatchObject({ 'cursor:articles': '6' });
	});

	test('runs overlapping pulls one after the other', async () => {
		server.write('articles', { id: 2, title: 'Edited' });
		const client = sync();

		const reports = await Promise.all([client.pull(), client.pull()]);

		expect(reports.map((report) => report.changes)).toEqual([1, 0]);
	});

	test('deletes every cursor when the permissions change, and resyncs on the next pull', async () => {
		server.permissionsHash = 'permissions-2';
		server.hide('articles', 4);

		const report = await sync().pull();

		expect(report).toEqual({ initial: [], changes: 0, deletes: 0, resynced: true, schemaChanged: false });
		expect(await meta()).toMatchObject({ permissions_hash: 'permissions-2' });
		expect(Object.keys(await meta()).filter((key) => key.startsWith('cursor:'))).toEqual([]);

		const resync = await sync().pull();

		expect(resync).toMatchObject({ initial: ['articles', 'authors'], resynced: false });
		expect(await titles()).toEqual(['Article 1', 'Article 2', 'Article 3', 'Article 5']);
	});

	test('reports changed permissions seen on the head request', async () => {
		await db.exec(`DELETE FROM _meta WHERE key = 'cursor:authors'`);
		server.permissionsHash = 'permissions-2';

		await expect(sync().pull()).resolves.toMatchObject({ initial: [], resynced: true });

		expect(server.requests).toEqual(['/local-first/app/changes']);
		expect(await meta()).not.toHaveProperty(['cursor:articles']);
	});

	test('keeps syncing the local projection when the server has a newer schema', async () => {
		server.schemaHash = 'newer';
		// A new field and a new collection wait for a rebuild; a dropped field (tags) stays NULL.
		server.write('articles', { id: 2, title: 'Edited', published: true, subtitle: 'New field' });
		server.write('venues', { id: 1, name: 'New collection' });

		const report = await sync().pull();

		expect(report).toEqual({ initial: [], changes: 1, deletes: 0, resynced: false, schemaChanged: true });
		expect((await rows('articles'))[1]).toEqual({ id: 2, title: 'Edited', published: 1, tags: null });
		expect(await meta()).toMatchObject({ server_schema_hash: 'newer', schema_hash: await hashSchema(local) });
	});

	test('reports no schema change when the hashes match', async () => {
		await expect(sync().pull()).resolves.toMatchObject({ schemaChanged: false });
	});
});

describe('requests', () => {
	test('send the token as a Bearer header', async () => {
		await sync().pull();

		expect(new Set(server.authorization)).toEqual(new Set(['Bearer secret']));
	});

	test('send no Authorization header without a token', async () => {
		await sync({ token: async () => null }).pull();

		expect(new Set(server.authorization)).toEqual(new Set([null]));
	});

	test('keep the path of the URL and use the given target', async () => {
		await sync({ url: 'https://cms.test/directus/', target: 'admin' }).pull();

		expect(server.requests[0]).toBe('/directus/local-first/admin/changes');
		expect(server.requests[1]).toMatch(/^\/directus\/local-first\/admin\/rows\/articles\?/);
	});

	test('throw an error with the status on an HTTP error', async () => {
		server.status = 403;

		await expect(sync().pull()).rejects.toMatchObject({
			message: 'GET /local-first/app/changes failed with status 403',
			status: 403,
		});
	});
});
