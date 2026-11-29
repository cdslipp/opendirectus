import type { SchemaOverview } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { up } from '../database/migrations/20261129A-add-sync-log.js';
import emitter from '../emitter.js';
import { onSyncLogAppend, registerSyncLogHooks } from './hooks.js';
import { SyncLog } from './log.js';

vi.mock('../database/index.js');
vi.mock('../logger/index.js', () => ({ useLogger: () => ({ warn: vi.fn() }) }));

vi.mock('../utils/get-schema.js', () => ({
	getSchema: async () =>
		({
			collections: {
				articles: { fields: { id: { sync: [] }, title: { sync: ['app'] } } },
				logs: { fields: { id: { sync: [] }, line: { sync: [] } } },
			},
		}) as unknown as SchemaOverview,
}));

let db: Knex;

beforeAll(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await up(db);
	vi.mocked(getDatabase).mockReturnValue(db);
	registerSyncLogHooks();
});

afterAll(async () => {
	await db.destroy();
});

describe('registerSyncLogHooks', () => {
	test('logs writes to synced collections as upsert/delete and notifies listeners', async () => {
		const seen: string[] = [];
		const stop = onSyncLogAppend((entry) => seen.push(`${entry.seq}:${entry.key}:${entry.action}`));

		const context = { database: db, schema: null, accountability: null };

		await emitter.emitAction('items.create', { collection: 'articles', key: 1 }, context);
		await emitter.emitAction('items.update', { collection: 'articles', keys: [1, 2] }, context);
		await emitter.emitAction('items.delete', { collection: 'articles', keys: [2], payload: [2] }, context);
		await emitter.emitAction('items.create', { collection: 'logs', key: 1 }, context); // nothing synced

		await vi.waitFor(() => expect(seen).toHaveLength(4));
		stop();

		expect(seen).toEqual(['1:1:upsert', '2:1:upsert', '3:2:upsert', '4:2:delete']);
		expect(await new SyncLog(db).head()).toBe(4);
	});
});
