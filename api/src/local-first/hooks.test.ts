import { useEnv } from '@directus/env';
import type { Accountability, EventContext, SchemaOverview } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { up as upLog } from '../database/migrations/20261129A-add-sync-log.js';
import { up } from '../database/migrations/20261129B-add-sync-ownership.js';
import emitter from '../emitter.js';
import { ItemsService } from '../services/items.js';
import { onSyncLogAppend, registerSyncLogHooks, replicationItemsService } from './hooks.js';
import { SyncLog, type SyncLogEntry } from './log.js';
import { nodeId, ownersOf, recordOwner } from './node.js';

vi.mock('@directus/env', () => ({ useEnv: vi.fn(() => ({})) }));
vi.mock('../database/index.js');
vi.mock('../services/items.js');
vi.mock('../logger/index.js', () => ({ useLogger: () => ({ warn: vi.fn() }) }));

const schema = {
	collections: {
		articles: { primary: 'id', fields: { id: { sync: [] }, title: { sync: ['app'] } } },
		logs: { primary: 'id', fields: { id: { sync: [] }, line: { sync: [] } } },
	},
} as unknown as SchemaOverview;

vi.mock('../utils/get-schema.js', () => ({ getSchema: async () => schema }));

const PEER = 'peer-node';

let db: Knex;
let self: string;
let seen: SyncLogEntry[];

const local: Accountability = { user: 'u1', role: 'r1', roles: ['r1'], admin: false, app: true, ip: null };
const replicated: Accountability = { ...local, replication: { origin: PEER } };

const context = (accountability: Accountability | null): EventContext => ({ database: db, schema, accountability });

/** The entries appended while `write` runs */
async function appended(count: number, write: () => void): Promise<SyncLogEntry[]> {
	seen = [];
	write();
	await vi.waitFor(() => expect(seen).toHaveLength(count));
	return seen;
}

beforeAll(async () => {
	vi.mocked(useEnv).mockReturnValue({});
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await upLog(db);
	await up(db);
	vi.mocked(getDatabase).mockReturnValue(db);
	registerSyncLogHooks();
	onSyncLogAppend((entry) => seen.push(entry));
	self = await nodeId();
});

beforeEach(async () => {
	await db('directus_sync_log').delete();
	await db('directus_sync_rows').delete();
});

afterAll(async () => {
	await db.destroy();
});

describe('registerSyncLogHooks', () => {
	test('logs writes to synced collections as upsert/delete with this node as origin', async () => {
		const entries = await appended(4, () => {
			emitter.emitAction('items.create', { collection: 'articles', key: 1 }, context(null));
			emitter.emitAction('items.update', { collection: 'articles', keys: [1, 2] }, context(null));
			emitter.emitAction('items.delete', { collection: 'articles', keys: [2], payload: [2] }, context(null));
			emitter.emitAction('items.create', { collection: 'logs', key: 1 }, context(null)); // nothing synced
		});

		expect(entries.map(({ key, action, origin }) => `${key}:${action}:${origin === self}`)).toEqual([
			'1:upsert:true',
			'1:upsert:true',
			'2:upsert:true',
			'2:delete:true',
		]);

		expect(await new SyncLog(db, self).changesSince(0, ['articles', 'logs'], 10, self)).toMatchObject({
			entries: [{ key: '1' }, { key: '2', action: 'delete' }],
		});
	});

	test('a local create makes this node the owner; an update or delete records nothing', async () => {
		await appended(3, () => {
			emitter.emitAction('items.create', { collection: 'articles', key: 1 }, context(local));
			emitter.emitAction('items.update', { collection: 'articles', keys: [2] }, context(local));
			emitter.emitAction('items.delete', { collection: 'articles', keys: [3], payload: [3] }, context(local));
		});

		expect(await ownersOf(db, 'articles', ['1', '2', '3'])).toEqual(new Map([['1', self]]));
	});

	test('a replicated write keeps its origin, takes its owner from it, and is not logged as local', async () => {
		await recordOwner(db, 'articles', '2', 'earlier-owner', { replace: false });

		const entries = await appended(3, () => {
			emitter.emitAction('items.create', { collection: 'articles', key: 1 }, context(replicated));
			emitter.emitAction('items.update', { collection: 'articles', keys: [2] }, context(replicated));
			emitter.emitAction('items.delete', { collection: 'articles', keys: [3], payload: [3] }, context(replicated));
		});

		expect(entries.map((entry) => entry.origin)).toEqual([PEER, PEER, PEER]);
		expect(await new SyncLog(db, self).changesSince(0, ['articles'], 10, self)).toEqual({ entries: [], more: false });

		expect(await ownersOf(db, 'articles', ['1', '2', '3'])).toEqual(
			new Map([
				['1', PEER],
				['2', 'earlier-owner'],
			]),
		);
	});

	test('refuses local writes to rows another node owns, naming the owner', async () => {
		await recordOwner(db, 'articles', '1', PEER, { replace: false });
		await recordOwner(db, 'articles', '2', self, { replace: false });

		const refused = new RegExp(`owned by node "${PEER}"`);

		await expect(
			emitter.emitFilter('items.update', { title: 'x' }, { collection: 'articles', keys: [1] }, context(local)),
		).rejects.toThrow(refused);

		await expect(emitter.emitFilter('items.delete', [2, 1], { collection: 'articles' }, context(null))).rejects.toThrow(
			refused,
		);

		await expect(
			emitter.emitFilter('items.create', { id: 1, title: 'x' }, { collection: 'articles' }, context(local)),
		).rejects.toMatchObject({ code: 'FORBIDDEN' });
	});

	test('allows writes to own rows, rows without an owner, unsynced collections, and replication', async () => {
		await recordOwner(db, 'articles', '1', PEER, { replace: false });
		await recordOwner(db, 'articles', '2', self, { replace: false });
		await recordOwner(db, 'logs', '1', PEER, { replace: false });

		const update = (collection: string, keys: number[], accountability: Accountability | null) =>
			emitter.emitFilter('items.update', { title: 'x' }, { collection, keys }, context(accountability));

		await expect(update('articles', [2, 3], local)).resolves.toEqual({ title: 'x' });
		await expect(update('logs', [1], local)).resolves.toEqual({ title: 'x' });
		await expect(update('articles', [1], replicated)).resolves.toEqual({ title: 'x' });

		await expect(
			emitter.emitFilter('items.create', { title: 'new' }, { collection: 'articles' }, context(local)),
		).resolves.toEqual({ title: 'new' });

		await expect(
			emitter.emitFilter('items.delete', [1], { collection: 'articles' }, context(replicated)),
		).resolves.toEqual([1]);
	});
});

describe('replicationItemsService', () => {
	test('writes under the given accountability, marked as replication of the origin', () => {
		replicationItemsService('articles', PEER, { schema, knex: db, accountability: local });

		expect(ItemsService).toHaveBeenLastCalledWith('articles', {
			schema,
			knex: db,
			accountability: { ...local, replication: { origin: PEER } },
		});
	});

	test('without an accountability, writes as an admin', () => {
		replicationItemsService('articles', PEER, { schema });

		const options = vi.mocked(ItemsService).mock.lastCall![1];
		expect(options.accountability).toMatchObject({ admin: true, replication: { origin: PEER } });
	});
});
