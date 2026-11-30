import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { down, up } from '../database/migrations/20261129A-add-sync-log.js';
import * as ownership from '../database/migrations/20261129B-add-sync-ownership.js';
import { SyncLog } from './log.js';

let db: Knex;
let log: SyncLog;

beforeEach(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await up(db);
	await ownership.up(db);
	log = new SyncLog(db, 'self');
});

afterEach(async () => {
	await ownership.down(db);
	await down(db);
	await db.destroy();
});

describe('SyncLog', () => {
	test('append returns increasing seqs with an ISO timestamp', async () => {
		const first = await log.append('articles', '1', 'upsert');
		const second = await log.append('articles', '2', 'delete');

		expect(first).toMatchObject({ seq: 1, collection: 'articles', key: '1', action: 'upsert' });
		expect(second.seq).toBe(2);
		expect(new Date(first.timestamp).toISOString()).toBe(first.timestamp);
	});

	test('head is 0 when empty, then the highest seq, optionally per collection', async () => {
		expect(await log.head()).toBe(0);

		await log.append('articles', '1', 'upsert');
		await log.append('authors', '1', 'upsert');

		expect(await log.head()).toBe(2);
		expect(await log.head(['articles'])).toBe(1);
		expect(await log.head(['tags'])).toBe(0);
	});

	test('changesSince returns one entry per key at its highest seq, in seq order', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'upsert'); // 2
		await log.append('articles', '1', 'upsert'); // 3
		await log.append('authors', '1', 'upsert'); // 4
		await log.append('articles', '2', 'delete'); // 5
		await log.append('tags', '1', 'upsert'); // 6, not asked for

		const { entries, more } = await log.changesSince(0, ['articles', 'authors'], 10);

		expect(entries.map(({ seq, collection, key, action }) => ({ seq, collection, key, action }))).toEqual([
			{ seq: 3, collection: 'articles', key: '1', action: 'upsert' },
			{ seq: 4, collection: 'authors', key: '1', action: 'upsert' },
			{ seq: 5, collection: 'articles', key: '2', action: 'delete' },
		]);

		expect(more).toBe(false);
	});

	test('changesSince excludes seqs at or below since', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'upsert'); // 2

		const { entries } = await log.changesSince(1, ['articles'], 10);

		expect(entries.map((entry) => entry.key)).toEqual(['2']);
	});

	test('changesSince pages by limit and says whether more remain', async () => {
		for (const key of ['1', '2', '3']) await log.append('articles', key, 'upsert');

		const page1 = await log.changesSince(0, ['articles'], 2);
		expect(page1.entries.map((entry) => entry.seq)).toEqual([1, 2]);
		expect(page1.more).toBe(true);

		const page2 = await log.changesSince(page1.entries.at(-1)!.seq, ['articles'], 2);
		expect(page2.entries.map((entry) => entry.seq)).toEqual([3]);
		expect(page2.more).toBe(false);
	});

	test('changesSince with no collections is empty', async () => {
		await log.append('articles', '1', 'upsert');

		expect(await log.changesSince(0, [], 10)).toEqual({ entries: [], more: false });
	});

	test('append records this node as the origin unless given another', async () => {
		expect(await log.append('articles', '1', 'upsert')).toMatchObject({ origin: 'self' });
		expect(await log.append('articles', '2', 'upsert', 'peer')).toMatchObject({ origin: 'peer' });

		const { entries } = await log.changesSince(0, ['articles'], 10);
		expect(entries.map((entry) => entry.origin)).toEqual(['self', 'peer']);
	});

	test('changesSince and head with an origin read only that origin, its latest seq per key', async () => {
		await log.append('articles', '1', 'upsert', 'peer'); // 1
		await log.append('articles', '2', 'upsert'); // 2
		await log.append('articles', '1', 'upsert'); // 3, self, newer than peer's
		await log.append('articles', '3', 'upsert', 'peer'); // 4

		const peer = await log.changesSince(0, ['articles'], 10, 'peer');

		expect(peer.entries.map(({ seq, key }) => ({ seq, key }))).toEqual([
			{ seq: 1, key: '1' },
			{ seq: 4, key: '3' },
		]);

		const self = await log.changesSince(0, ['articles'], 10, 'self');
		expect(self.entries.map((entry) => entry.seq)).toEqual([2, 3]);

		expect(await log.head(undefined, 'peer')).toBe(4);
		expect(await log.head(undefined, 'self')).toBe(3);
		expect(await log.head(undefined, 'other')).toBe(0);
	});

	test("entries logged before origins existed are this node's", async () => {
		await db('directus_sync_log').insert({ collection: 'articles', item_key: '1', action: 'upsert', origin: null });
		await log.append('articles', '2', 'upsert', 'peer');

		const self = await log.changesSince(0, ['articles'], 10, 'self');
		expect(self.entries.map(({ key, origin }) => ({ key, origin }))).toEqual([{ key: '1', origin: 'self' }]);
		expect(await log.head(undefined, 'self')).toBe(1);
		expect((await log.changesSince(0, ['articles'], 10, 'peer')).entries.map((entry) => entry.key)).toEqual(['2']);
	});
});
