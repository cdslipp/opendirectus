import { createHash } from 'node:crypto';
import { canonicalJson, hashSchema, projectSchema } from '@directus/local-first';
import type { Accountability, Item, SchemaOverview, Snapshot, SnapshotField } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { up } from '../database/migrations/20261129A-add-sync-log.js';
import { fetchPermissions } from '../permissions/lib/fetch-permissions.js';
import { fetchPolicies } from '../permissions/lib/fetch-policies.js';
import { ItemsService } from '../services/items.js';
import { readChanges } from './changes.js';
import { SyncLog } from './log.js';

vi.mock('../database/index.js');
vi.mock('../services/items.js');
vi.mock('../permissions/lib/fetch-permissions.js');
vi.mock('../permissions/lib/fetch-policies.js');

const schema = {
	collections: { articles: { primary: 'id', fields: {} } },
	relations: [],
} as unknown as SchemaOverview;

vi.mock('../utils/get-schema.js', () => ({ getSchema: async () => schema }));
vi.mock('../utils/get-snapshot.js', () => ({ getSnapshot: async () => snapshot }));

function field(name: string, sync: string[] | null, primary = false): SnapshotField {
	return {
		collection: 'articles',
		field: name,
		type: 'string',
		meta: { collection: 'articles', field: name, sync },
		schema: { is_primary_key: primary, is_nullable: !primary, default_value: null, has_auto_increment: false },
	} as unknown as SnapshotField;
}

/** `title` and `body` sync to `app`; `secret` stays on the server. */
const snapshot = {
	version: 1,
	directus: '0.0.0',
	vendor: 'sqlite',
	collections: [],
	fields: [field('id', null, true), field('title', ['app']), field('body', ['app']), field('secret', null)],
	systemFields: [],
	relations: [],
} as Snapshot;

const user = { user: 'u1', role: 'r1', roles: ['r1'], admin: false, app: true, ip: null } as unknown as Accountability;
const context = { accountability: user, schema };

let db: Knex;
let log: SyncLog;
let rows: Record<string, Item>;
let readMany: ReturnType<typeof vi.fn>;

beforeEach(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await up(db);
	log = new SyncLog(db);

	vi.mocked(getDatabase).mockReturnValue(db);
	vi.mocked(fetchPolicies).mockResolvedValue(['p1']);
	vi.mocked(fetchPermissions).mockResolvedValue([{ collection: 'articles', action: 'read', fields: ['*'] } as any]);

	// What the user may read: `*` is narrowed by permissions, so rows only carry readable fields
	rows = {
		'1': { id: '1', title: 'One', body: 'Body one' },
		'2': { id: '2', title: 'Two', body: 'Body two' },
		'3': { id: '3', title: 'Three', body: 'Body three' },
	};

	readMany = vi.fn(async (keys: string[]) => keys.flatMap((key) => (rows[key] ? [rows[key]] : [])));
	vi.mocked(ItemsService).mockImplementation(() => ({ readMany }) as unknown as ItemsService);
});

afterEach(async () => {
	vi.clearAllMocks();
	await db.destroy();
});

describe('readChanges', () => {
	test('without since returns the head and the hashes, no changes', async () => {
		await log.append('articles', '1', 'upsert');
		await log.append('articles', '2', 'upsert');

		const page = await readChanges('app', {}, context);

		expect(page).toEqual({
			schema_hash: await hashSchema(projectSchema(snapshot, 'app').schema),
			permissions_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
			changes: [],
			next: 2,
			more: false,
		});

		expect(readMany).not.toHaveBeenCalled();
	});

	test('returns one entry per key with its current projected fields', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'upsert'); // 2
		await log.append('articles', '1', 'upsert'); // 3

		const page = await readChanges('app', { since: '0' }, context);

		expect(page.changes).toEqual([
			{ seq: 2, collection: 'articles', key: '2', action: 'upsert', item: { id: '2', title: 'Two', body: 'Body two' } },
			{ seq: 3, collection: 'articles', key: '1', action: 'upsert', item: { id: '1', title: 'One', body: 'Body one' } },
		]);

		expect(page).toMatchObject({ next: 3, more: false });
		expect(ItemsService).toHaveBeenCalledWith('articles', expect.objectContaining({ accountability: user, schema }));
		expect(readMany).toHaveBeenCalledWith(['2', '1'], { fields: ['*'] });
	});

	test('pages with more and next', async () => {
		for (const key of ['1', '2', '3']) await log.append('articles', key, 'upsert');

		const page1 = await readChanges('app', { since: '0', limit: '2' }, context);
		expect(page1.changes.map((change) => change.key)).toEqual(['1', '2']);
		expect(page1).toMatchObject({ next: 2, more: true });

		const page2 = await readChanges('app', { since: String(page1.next), limit: '2' }, context);
		expect(page2.changes.map((change) => change.key)).toEqual(['3']);
		expect(page2).toMatchObject({ next: 3, more: false });
	});

	test('keeps the cursor when nothing changed', async () => {
		await log.append('articles', '1', 'upsert');

		expect(await readChanges('app', { since: '1' }, context)).toMatchObject({ changes: [], next: 1, more: false });
	});

	test('reports a row the user can no longer read, and a deleted row, as a delete', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'delete'); // 2

		delete rows['1']; // revoked: readMany doesn't return it

		const page = await readChanges('app', { since: '0' }, context);

		expect(page.changes).toEqual([
			{ seq: 1, collection: 'articles', key: '1', action: 'delete', item: null },
			{ seq: 2, collection: 'articles', key: '2', action: 'delete', item: null },
		]);
	});

	test('a collection without read access produces no entries while paging still advances', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'upsert'); // 2
		await log.append('articles', '3', 'upsert'); // 3

		vi.mocked(fetchPermissions).mockResolvedValue([]);

		const page1 = await readChanges('app', { since: '0', limit: '2' }, context);

		expect(page1.changes).toEqual([]);
		expect(page1).toMatchObject({ next: 2, more: true });
		expect(readMany).not.toHaveBeenCalled();

		const page2 = await readChanges('app', { since: String(page1.next), limit: '2' }, context);

		expect(page2.changes).toEqual([]);
		expect(page2).toMatchObject({ next: 3, more: false });
	});

	test('sends a projected field the user cannot read as null, and never unprojected fields', async () => {
		await log.append('articles', '1', 'upsert');
		rows['1'] = { id: '1', title: 'One', secret: 'not projected' }; // `body` unreadable

		const page = await readChanges('app', { since: '0' }, context);

		expect(page.changes[0]!.item).toEqual({ id: '1', title: 'One', body: null });
	});

	test('rejects a target that does not match the pattern', async () => {
		await expect(readChanges('Bad Target', {}, context)).rejects.toThrow(/must match/);
		await expect(readChanges('../app', {}, context)).rejects.toThrow(/must match/);
	});

	test('rejects an invalid since or limit, and caps limit at 1000', async () => {
		await expect(readChanges('app', { since: '-1' }, context)).rejects.toThrow(/since/);
		await expect(readChanges('app', { since: 'abc' }, context)).rejects.toThrow(/since/);
		await expect(readChanges('app', { since: '0', limit: '0' }, context)).rejects.toThrow(/limit/);

		const changesSince = vi.spyOn(SyncLog.prototype, 'changesSince');
		await readChanges('app', { since: '0', limit: '5000' }, context);
		expect(changesSince).toHaveBeenCalledWith(0, ['articles'], 1000);

		await readChanges('app', { since: '0' }, context);
		expect(changesSince).toHaveBeenLastCalledWith(0, ['articles'], 500);
		changesSince.mockRestore();
	});

	test('hashes the read permissions for the target collections, and uses "admin" for admins', async () => {
		const page = await readChanges('app', {}, context);

		const expected = createHash('sha256')
			.update(canonicalJson([canonicalJson({ collection: 'articles', action: 'read', fields: ['*'] })]))
			.digest('hex');

		expect(page.permissions_hash).toBe(expected);

		expect(fetchPermissions).toHaveBeenCalledWith(
			{ action: 'read', policies: ['p1'], accountability: user, collections: ['articles'] },
			{ schema, knex: db },
		);

		const admin = await readChanges('app', {}, { accountability: { ...user, admin: true }, schema });
		expect(admin.permissions_hash).toBe('admin');
	});

	test('an admin sees everything even without permissions', async () => {
		await log.append('articles', '1', 'upsert'); // 1
		await log.append('articles', '2', 'delete'); // 2

		vi.mocked(fetchPermissions).mockResolvedValue([]);

		const admin = { ...user, admin: true };
		const page = await readChanges('app', { since: '0' }, { accountability: admin, schema });

		expect(page.changes).toEqual([
			{ seq: 1, collection: 'articles', key: '1', action: 'upsert', item: { id: '1', title: 'One', body: 'Body one' } },
			{ seq: 2, collection: 'articles', key: '2', action: 'delete', item: null },
		]);
	});

	test('a target nobody syncs to has no collections and no changes', async () => {
		await log.append('articles', '1', 'upsert');

		const page = await readChanges('kiosk', { since: '0' }, context);

		expect(page).toMatchObject({ changes: [], next: 0, more: false });
		expect(page.schema_hash).toBe(await hashSchema({ version: 1, target: 'kiosk', collections: [] }));
	});
});
