import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { beforeEach, describe, expect, test } from 'vitest';
import type { SqlDriver } from '../client/driver.js';
import { migrate } from '../client/migrate.js';
import { createSync } from '../client/sync.js';
import { hashSchema } from '../hash.js';
import { createFakeServer, type FakeServer } from '../test-utils/fake-server.js';
import { collection, field, schema } from '../test-utils/local-schema.js';
import { fromSqliteWasm } from './sqlite-wasm.js';

const local = schema(
	collection('articles', [field('title'), field('published', { type: 'boolean' }), field('tags', { type: 'csv' })]),
	collection('authors', [field('name')]),
);

/** sqlite-wasm runs in Node for in-memory databases, which is all this test needs. */
const sqlite3 = await sqlite3InitModule();

let db: SqlDriver;
let server: FakeServer;

beforeEach(async () => {
	db = fromSqliteWasm(new sqlite3.oo1.DB(':memory:', 'c'));

	await migrate(db, local, await hashSchema(local));

	server = createFakeServer(await hashSchema(local));

	for (const id of [1, 2, 3, 4, 5]) {
		server.write('articles', { id, title: `Article ${id}`, published: id === 1, tags: ['a'] });
	}

	server.write('authors', { id: 1, name: 'Ada' });
});

function sync() {
	return createSync({
		db,
		schema: local,
		url: 'https://cms.test',
		token: () => 'secret',
		fetch: server.fetch,
		pageSize: 2,
	});
}

async function rows(table: string) {
	return db.all(`SELECT * FROM "${table}" ORDER BY id`);
}

describe('fromSqliteWasm', () => {
	test('brings the database up to the schema and pulls the initial rows', async () => {
		const report = await sync().pull();

		expect(report).toEqual({
			initial: ['articles', 'authors'],
			changes: 0,
			deletes: 0,
			resynced: false,
			schemaChanged: false,
		});

		expect(await rows('articles')).toEqual([
			{ id: 1, title: 'Article 1', published: 1, tags: '["a"]' },
			{ id: 2, title: 'Article 2', published: 0, tags: '["a"]' },
			{ id: 3, title: 'Article 3', published: 0, tags: '["a"]' },
			{ id: 4, title: 'Article 4', published: 0, tags: '["a"]' },
			{ id: 5, title: 'Article 5', published: 0, tags: '["a"]' },
		]);

		expect(await rows('authors')).toEqual([{ id: 1, name: 'Ada' }]);

		const cursors = await db.all<{ key: string; value: string }>(
			`SELECT key, value FROM "_meta" WHERE key LIKE 'cursor:%'`,
		);

		expect(Object.fromEntries(cursors.map(({ key, value }) => [key, value]))).toEqual({
			'cursor:articles': '6',
			'cursor:authors': '6',
		});
	});

	test('applies the changes the server logged since the last pull', async () => {
		await sync().pull();

		server.write('articles', { id: 6, title: 'Article 6', published: false, tags: [] });
		server.remove('articles', 2);

		const report = await sync().pull();

		expect(report).toEqual({ initial: [], changes: 2, deletes: 1, resynced: false, schemaChanged: false });

		expect((await rows('articles')).map((row) => row['title'])).toEqual([
			'Article 1',
			'Article 3',
			'Article 4',
			'Article 5',
			'Article 6',
		]);
	});
});
