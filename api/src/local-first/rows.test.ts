import { ForbiddenError, InvalidQueryError } from '@directus/errors';
import type { Accountability, Item, SchemaOverview, Snapshot, SnapshotField } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { ItemsService } from '../services/items.js';
import { readRows, type RowsPage } from './rows.js';

vi.mock('../database/index.js');
vi.mock('../services/items.js');

const schema = {
	collections: {
		articles: { primary: 'id', fields: { id: { type: 'uuid' } } },
		secrets: { primary: 'id', fields: { id: { type: 'uuid' } } },
	},
	relations: [],
} as unknown as SchemaOverview;

vi.mock('../utils/get-schema.js', () => ({ getSchema: async () => schema }));
vi.mock('../utils/get-snapshot.js', () => ({ getSnapshot: async () => snapshot }));

function field(collection: string, name: string, sync: string[] | null, primary = false): SnapshotField {
	return {
		collection,
		field: name,
		type: primary ? 'uuid' : 'string',
		meta: { collection, field: name, sync },
		schema: { is_primary_key: primary, is_nullable: !primary, default_value: null, has_auto_increment: false },
	} as unknown as SnapshotField;
}

/** `articles` syncs `title` and `body` to `app`; nothing of `secrets` is synced. */
const snapshot = {
	version: 1,
	directus: '0.0.0',
	vendor: 'sqlite',
	collections: [],
	fields: [
		field('articles', 'id', null, true),
		field('articles', 'title', ['app']),
		field('articles', 'body', ['app']),
		field('articles', 'internal', null),
		field('secrets', 'id', null, true),
		field('secrets', 'value', null),
	],
	systemFields: [],
	relations: [],
} as Snapshot;

const user = { user: 'u1', role: 'r1', roles: ['r1'], admin: false, app: true, ip: null } as unknown as Accountability;
const context = { accountability: user, schema };

const uuid = (prefix: string) => `${prefix}000000-0000-4000-8000-000000000000`;
const keys = ['0a', '1b', '2c', '9d', 'a0'].map(uuid);

let db: Knex;
let hidden: Set<string>;
let readMany: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });

	await db.schema.createTable('articles', (table) => {
		table.uuid('id').primary();
		table.string('title');
	});

	// Inserted out of key order
	for (const index of [3, 0, 4, 2, 1]) await db('articles').insert({ id: keys[index]!, title: `Article ${index}` });

	vi.mocked(getDatabase).mockReturnValue(db);
	hidden = new Set();

	// What the user may read: hidden rows are missing, and `body` is not a readable field
	readMany = vi.fn(async (requested: string[]) => {
		const rows: Item[] = await db('articles').whereIn('id', requested).orderBy('id');
		return rows.filter((row) => !hidden.has(row['id'])).map((row) => ({ ...row, internal: 'not projected' }));
	});

	vi.mocked(ItemsService).mockImplementation(() => ({ readMany }) as unknown as ItemsService);
});

afterEach(async () => {
	vi.clearAllMocks();
	await db.destroy();
});

/** Every page, following `next` the way the client does. */
async function pages(limit: string): Promise<RowsPage[]> {
	const result: RowsPage[] = [];
	let after: string | undefined;

	for (;;) {
		const page = await readRows('app', 'articles', after === undefined ? { limit } : { after, limit }, context);
		result.push(page);

		if (!page.more) return result;

		after = String(page.next);
	}
}

const titles = (page: RowsPage) => page.items.map((item) => item['title']);

describe('readRows', () => {
	test('pages uuid keys in order, with the projected fields', async () => {
		const result = await pages('2');

		expect(result.map(titles)).toEqual([['Article 0', 'Article 1'], ['Article 2', 'Article 3'], ['Article 4']]);

		expect(result.map(({ next, more }) => ({ next, more }))).toEqual([
			{ next: keys[1], more: true },
			{ next: keys[3], more: true },
			{ next: keys[4], more: false },
		]);

		expect(result[2]!.items).toEqual([{ id: keys[4], title: 'Article 4', body: null }]);
		expect(ItemsService).toHaveBeenCalledWith('articles', expect.objectContaining({ accountability: user, schema }));
		expect(readMany).toHaveBeenNthCalledWith(1, [keys[0], keys[1]], { fields: ['*'] });
	});

	test('ends with an empty page when the last page was full', async () => {
		await db('articles').where('id', keys[4]!).delete();

		const result = await pages('2');

		expect(result.at(-1)).toEqual({ items: [], next: null, more: false });
		expect(readMany).toHaveBeenCalledTimes(2);
	});

	test('skips no row when an earlier one is deleted between pages', async () => {
		const first = await readRows('app', 'articles', { limit: '2' }, context);
		await db('articles').where('id', keys[0]!).delete();

		const second = await readRows('app', 'articles', { after: String(first.next), limit: '2' }, context);

		expect(titles(second)).toEqual(['Article 2', 'Article 3']);
	});

	test('skips hidden rows and keeps paging, past a page with none to show', async () => {
		hidden = new Set([keys[1]!, keys[2]!, keys[3]!]);

		const result = await pages('2');

		expect(result.map(titles)).toEqual([['Article 0'], [], ['Article 4']]);
		expect(result[1]).toMatchObject({ next: keys[3], more: true });
	});

	test('treats a collection the user cannot read at all as hidden rows', async () => {
		readMany.mockRejectedValue(new ForbiddenError());

		await expect(readRows('app', 'articles', { limit: '2' }, context)).resolves.toEqual({
			items: [],
			next: keys[1],
			more: true,
		});
	});

	test('passes on any other error', async () => {
		readMany.mockRejectedValue(new Error('database down'));

		await expect(readRows('app', 'articles', {}, context)).rejects.toThrow('database down');
	});

	test.each([
		['app', 'secrets'],
		['app', 'unknown'],
		['app', 'directus_users'],
		['kiosk', 'articles'],
	])('rejects what is not in the projection: %s/%s', async (target, collection) => {
		const read = readRows(target, collection, {}, context);

		await expect(read).rejects.toThrow(InvalidQueryError);
		await expect(read).rejects.toThrow(/not found in target/);
		expect(readMany).not.toHaveBeenCalled();
	});

	test('rejects an invalid target, limit or after', async () => {
		await expect(readRows('../app', 'articles', {}, context)).rejects.toThrow(/must match/);
		await expect(readRows('app', 'articles', { limit: '0' }, context)).rejects.toThrow(/limit/);

		for (const after of ['', 'nope', [keys[0], keys[1]]]) {
			await expect(readRows('app', 'articles', { after }, context)).rejects.toThrow(/"after"/);
		}
	});

	test('defaults limit to 500 and caps it at 1000', async () => {
		const extra = Array.from({ length: 1000 }, (_, i) => ({
			id: `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
		}));

		await db.batchInsert('articles', extra, 100);

		const byDefault = await readRows('app', 'articles', {}, context);
		expect(byDefault.items).toHaveLength(500);

		const capped = await readRows('app', 'articles', { limit: '5000' }, context);
		expect(capped.items).toHaveLength(1000);
		expect(capped.more).toBe(true);
	});
});
