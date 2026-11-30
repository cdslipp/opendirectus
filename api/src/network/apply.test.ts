import type { SchemaOverview } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { replicationItemsService } from '../local-first/hooks.js';
import { applyChange } from './apply.js';

vi.mock('../local-first/hooks.js');

const schema = {
	collections: {
		notes: {
			primary: 'id',
			fields: { id: {}, title: {}, tags: { alias: true } },
		},
	},
} as unknown as SchemaOverview;

let db: Knex;
const service = { createOne: vi.fn(), updateOne: vi.fn(), deleteOne: vi.fn() };

beforeEach(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await db.schema.createTable('notes', (table) => table.string('id').primary());
	await db('notes').insert({ id: 'here' });
	vi.mocked(replicationItemsService).mockReturnValue(service as any);
});

afterEach(async () => {
	vi.clearAllMocks();
	await db.destroy();
});

const change = (key: string, action: 'upsert' | 'delete', item: Record<string, unknown> | null = null) => ({
	collection: 'notes',
	key,
	action,
	item,
	origin: 'node-b',
});

describe('applyChange', () => {
	test('creates a missing row as replication from the origin, with the fields this node has', async () => {
		await applyChange(db, schema, change('new', 'upsert', { id: 'new', title: 'T', tags: [1], gone: 'x' }));

		expect(replicationItemsService).toHaveBeenCalledWith('notes', 'node-b', { knex: db, schema });
		expect(service.createOne).toHaveBeenCalledWith({ id: 'new', title: 'T' });
	});

	test('updates a row that exists', async () => {
		await applyChange(db, schema, change('here', 'upsert', { id: 'here', title: 'T' }));
		expect(service.updateOne).toHaveBeenCalledWith('here', { title: 'T' });
	});

	test('deletes a row that exists; deleting a missing one is a no-op', async () => {
		await applyChange(db, schema, change('here', 'delete'));
		await applyChange(db, schema, change('missing', 'delete'));

		expect(service.deleteOne).toHaveBeenCalledTimes(1);
		expect(service.deleteOne).toHaveBeenCalledWith('here');
	});

	test('skips a collection this node does not have', async () => {
		await applyChange(db, schema, { ...change('x', 'upsert', { id: 'x' }), collection: 'unknown' });
		expect(replicationItemsService).not.toHaveBeenCalled();
	});
});
