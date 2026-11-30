import { useEnv } from '@directus/env';
import { SecretKey } from '@number0/iroh';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { up as upLog } from '../database/migrations/20261129A-add-sync-log.js';
import { up } from '../database/migrations/20261129B-add-sync-ownership.js';

vi.mock('@directus/env', () => ({ useEnv: vi.fn(() => ({})) }));
vi.mock('../database/index.js', () => ({ default: vi.fn() }));

let db: Knex;

beforeEach(async () => {
	vi.resetModules();
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await upLog(db);
	await up(db);
	vi.mocked(getDatabase).mockReturnValue(db);
});

afterEach(async () => {
	await db.destroy();
});

/** A fresh module, as after a restart */
const load = () => import('./node.js');

describe('nodeId', () => {
	test('is the iroh EndpointId when IROH_SECRET_KEY is configured', async () => {
		const secretKey = SecretKey.generate();
		vi.mocked(useEnv).mockReturnValue({ IROH_SECRET_KEY: Buffer.from(secretKey.toBytes()).toString('base64') });

		expect(await (await load()).nodeId()).toBe(secretKey.public().toString());
		expect(await db('directus_sync_node').count('* as count').first()).toEqual({ count: 0 });
	});

	test('without iroh, is generated once and survives a restart', async () => {
		vi.mocked(useEnv).mockReturnValue({});

		const first = await (await load()).nodeId();
		vi.resetModules();
		const second = await (await load()).nodeId();

		expect(first).toMatch(/^[0-9a-f-]{36}$/);
		expect(second).toBe(first);
		expect(await db('directus_sync_node').select('id', 'node_id')).toEqual([{ id: 1, node_id: first }]);
	});
});

describe('nodeId inside a write', () => {
	test('uses the connection of the write, even while another lookup waits for one', async () => {
		const { nodeId } = await load();
		let outside: Promise<string> | undefined;

		// sqlite has one connection, held by the transaction until it returns
		const inside = await db.transaction(async (trx) => {
			outside = nodeId();
			return nodeId(trx);
		});

		expect(await outside).toBe(inside);
	});

	test('does not remember an id that was rolled back', async () => {
		const { nodeId } = await load();
		let undone: string | undefined;

		await expect(
			db.transaction(async (trx) => {
				undone = await nodeId(trx);
				throw new Error('rollback');
			}),
		).rejects.toThrow('rollback');

		const kept = await nodeId();

		expect(kept).not.toBe(undone);
		expect(await db('directus_sync_node').select('node_id')).toEqual([{ node_id: kept }]);
	});
});

describe('ownership', () => {
	test('ownersOf returns recorded owners only; recordOwner replaces or keeps', async () => {
		const { ownersOf, recordOwner } = await load();

		await recordOwner(db, 'articles', '1', 'a', { replace: false });
		await recordOwner(db, 'articles', '1', 'b', { replace: false });
		await recordOwner(db, 'articles', '2', 'a', { replace: false });
		await recordOwner(db, 'articles', '2', 'b', { replace: true });

		expect(await ownersOf(db, 'articles', ['1', '2', '3'])).toEqual(
			new Map([
				['1', 'a'],
				['2', 'b'],
			]),
		);

		expect(await ownersOf(db, 'authors', ['1'])).toEqual(new Map());
		expect(await ownersOf(db, 'articles', [])).toEqual(new Map());
	});
});
