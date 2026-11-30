import { ForbiddenError, InvalidQueryError } from '@directus/errors';
import type { Accountability, Item, SchemaOverview, Snapshot, SnapshotField } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { fetchPermissions } from '../permissions/lib/fetch-permissions.js';
import { fetchPolicies } from '../permissions/lib/fetch-policies.js';
import { ItemsService } from '../services/items.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { readRows, type RowsPage } from './rows.js';

vi.mock('../database/index.js');
vi.mock('../services/items.js');
vi.mock('../permissions/lib/fetch-permissions.js');
vi.mock('../permissions/lib/fetch-policies.js');
const owners = new Map<string, string>();

vi.mock('./node.js', () => ({
	nodeId: async () => 'self',
	ownersOf: async (_knex: unknown, _collection: string, requested: string[]) =>
		new Map(requested.filter((key) => owners.has(key)).map((key) => [key, owners.get(key)!])),
}));

vi.mock('../utils/get-secret.js', () => ({ getSecret: () => 'a-secret-of-at-least-thirty-two-bytes' }));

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
	vi.mocked(fetchPolicies).mockResolvedValue(['p1']);
	vi.mocked(fetchPermissions).mockResolvedValue([{ collection: 'articles', action: 'read', fields: ['*'] } as any]);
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

		after = page.next!;
	}
}

const titles = (page: RowsPage) => page.items.map((item) => item['title']);

/** The key inside a page's cursor, which only the server can read. */
const scannedTo = (page: RowsPage) => (page.next === null ? null : decodeCursor(page.next, 'app', 'articles'));

describe('readRows', () => {
	test("with `owner`, only the rows that node owns; a row without an owner is this node's", async () => {
		owners.clear();
		owners.set(keys[1]!, 'peer');
		owners.set(keys[3]!, 'peer');
		owners.set(keys[4]!, 'other');

		const peer = await readRows('app', 'articles', { owner: 'peer', limit: '10' }, context);
		const self = await readRows('app', 'articles', { owner: 'self', limit: '10' }, context);

		expect(titles(peer)).toEqual(['Article 1', 'Article 3']);
		expect(titles(self)).toEqual(['Article 0', 'Article 2']);

		// The cursor still follows every key scanned
		expect(scannedTo(peer)).toBe(keys[4]);

		await expect(readRows('app', 'articles', { owner: '' }, context)).rejects.toThrow(InvalidQueryError);
	});

	test('pages uuid keys in order, with the projected fields', async () => {
		const result = await pages('2');

		expect(result.map(titles)).toEqual([['Article 0', 'Article 1'], ['Article 2', 'Article 3'], ['Article 4']]);

		expect(result.map(scannedTo)).toEqual([keys[1], keys[3], keys[4]]);
		expect(result.map((page) => page.more)).toEqual([true, true, false]);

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

		const second = await readRows('app', 'articles', { after: first.next, limit: '2' }, context);

		expect(titles(second)).toEqual(['Article 2', 'Article 3']);
	});

	test('skips hidden rows and keeps paging, past a page with none to show', async () => {
		hidden = new Set([keys[1]!, keys[2]!, keys[3]!]);

		const result = await pages('2');

		expect(result.map(titles)).toEqual([['Article 0'], [], ['Article 4']]);
		expect(result[1]!.more).toBe(true);
		expect(scannedTo(result[1]!)).toBe(keys[3]);
	});

	test('never shows the key of a hidden row', async () => {
		hidden = new Set(keys);

		for (const page of await pages('1')) {
			for (const key of keys) {
				expect(JSON.stringify(page)).not.toContain(key);
				if (page.next) expect(Buffer.from(page.next, 'base64url').toString('latin1')).not.toContain(key);
			}
		}
	});

	test('scans nothing for a user without read access to the collection', async () => {
		vi.mocked(fetchPermissions).mockResolvedValue([]);
		const query = vi.fn();
		db.on('query', query);

		await expect(readRows('app', 'articles', { limit: '1' }, context)).resolves.toEqual({
			items: [],
			next: null,
			more: false,
		});

		expect(query).not.toHaveBeenCalled();
		expect(readMany).not.toHaveBeenCalled();

		expect(fetchPermissions).toHaveBeenCalledWith(
			{ action: 'read', policies: ['p1'], accountability: user, collections: ['articles'] },
			{ schema, knex: db },
		);
	});

	test('lets an admin read without any permission rule', async () => {
		vi.mocked(fetchPermissions).mockResolvedValue([]);

		const page = await readRows('app', 'articles', {}, { accountability: { ...user, admin: true }, schema });

		expect(page.items).toHaveLength(5);
	});

	test('treats a refused read as hidden rows', async () => {
		readMany.mockRejectedValue(new ForbiddenError());

		const page = await readRows('app', 'articles', { limit: '2' }, context);

		expect(page).toMatchObject({ items: [], more: true });
		expect(scannedTo(page)).toBe(keys[1]);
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

	test('rejects an invalid target or limit', async () => {
		await expect(readRows('../app', 'articles', {}, context)).rejects.toThrow(/must match/);
		await expect(readRows('app', 'articles', { limit: '0' }, context)).rejects.toThrow(/limit/);
	});

	test('accepts only its own cursor as after', async () => {
		const foreign = encodeCursor(keys[0]!, 'app', 'secrets');

		for (const after of ['', 'nope', keys[0], foreign, [foreign, foreign]]) {
			const read = readRows('app', 'articles', { after }, context);

			await expect(read).rejects.toThrow(InvalidQueryError);
			await expect(read).rejects.toThrow(/"after"/);
		}

		expect(readMany).not.toHaveBeenCalled();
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
