import { beforeEach, describe, expect, test } from 'vitest';
import { hashSchema } from '../hash.js';
import { createFakeServer, type FakeServer } from '../test-utils/fake-server.js';
import { collection, field, schema } from '../test-utils/local-schema.js';
import { createMemoryDriver } from '../test-utils/node-sqlite-driver.js';
import type { LocalCollection, LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { migrate } from './migrate.js';
import { createSync, type Sync, type SyncOptions } from './sync.js';

/** A collection with the uuid primary key `id`, followed by `fields`. */
function uuidCollection(name: string, fields = [field('title')]): LocalCollection {
	return { ...collection(name), fields: [field('id', { type: 'uuid', nullable: false, primary: true }), ...fields] };
}

const local = schema(
	uuidCollection('notes', [
		field('title'),
		field('done', { type: 'boolean', nullable: false, default: false }),
		field('tags', { type: 'csv' }),
	]),
	collection('articles', [field('title')]),
	{ ...collection('counters'), fields: [field('id', { type: 'bigInteger', nullable: false, primary: true })] },
	{ ...uuidCollection('settings'), singleton: true },
);

let db: SqlDriver;
let server: FakeServer;
let client: Sync;

beforeEach(async () => {
	db = createMemoryDriver();
	await migrate(db, local, await hashSchema(local));

	server = createFakeServer(await hashSchema(local));
	server.singletons.add('settings');
	server.write('notes', { id: 'a', title: 'First', done: false, tags: ['x'] });
	server.write('notes', { id: 'b', title: 'Second', done: true, tags: null });
	server.write('articles', { id: 1, title: 'Article' });

	client = sync();
	await client.pull();
	server.requests.length = 0;
});

function sync(options: Partial<SyncOptions> = {}) {
	return createSync({
		db,
		schema: local,
		url: 'https://cms.test',
		token: () => 'secret',
		fetch: server.fetch,
		...options,
	});
}

async function notes() {
	return db.all('SELECT * FROM notes ORDER BY id');
}

async function note(id: string) {
	return (await db.all('SELECT * FROM notes WHERE id = ?', [id]))[0];
}

async function outbox() {
	return db.all('SELECT * FROM _outbox ORDER BY id');
}

async function statuses() {
	return (await outbox()).map((entry) => entry['status']);
}

/** Reject every write with `status`, and serve every read. */
function rejectWrites(status: number) {
	server.reject = (method) => (method === 'GET' ? undefined : status);
}

describe('write', () => {
	test('applies a create locally and queues it', async () => {
		await client.write('notes', 'create', 'c', { title: 'Third', tags: ['y'] });

		expect(await note('c')).toEqual({ id: 'c', title: 'Third', done: 0, tags: '["y"]' });

		expect(await outbox()).toEqual([
			{
				id: 1,
				collection: 'notes',
				action: 'create',
				item_key: 'c',
				payload: '{"title":"Third","tags":["y"]}',
				status: 'pending',
				error: null,
				created_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
			},
		]);

		expect(server.requests).toEqual([]);
	});

	test('merges an update into the local row', async () => {
		await client.write('notes', 'update', 'a', { done: true });
		await client.write('notes', 'update', 'b', { title: null, tags: ['z'] });

		expect(await notes()).toEqual([
			{ id: 'a', title: 'First', done: 1, tags: '["x"]' },
			{ id: 'b', title: null, done: 1, tags: '["z"]' },
		]);
	});

	test('removes the local row on a delete, and queues no payload', async () => {
		await client.write('notes', 'delete', 'a');

		expect(await note('a')).toBeUndefined();
		expect(await outbox()).toMatchObject([{ action: 'delete', item_key: 'a', payload: null }]);
	});

	test('leaves out the primary key and undefined values', async () => {
		await client.write('notes', 'update', 'a', { id: 'other', title: 'Edited', done: undefined });

		expect(await note('a')).toMatchObject({ title: 'Edited', done: 0 });
		expect(await note('other')).toBeUndefined();
		expect(await outbox()).toMatchObject([{ item_key: 'a', payload: '{"title":"Edited"}' }]);
	});

	test('allows updates and deletes with an integer primary key', async () => {
		await client.write('articles', 'update', 1, { title: 'Edited' });
		expect(await db.all('SELECT * FROM articles')).toEqual([{ id: 1, title: 'Edited' }]);

		await client.write('articles', 'delete', 1);
		await expect(client.push()).resolves.toMatchObject({ sent: 2, failed: 0 });
		expect(server.item('articles', 1)).toBeUndefined();
	});

	test.each(['articles', 'counters'])('rejects a create in %s, which has an integer primary key', async (name) => {
		await expect(client.write(name, 'create', 9)).rejects.toThrow(/Use a uuid primary key/);

		expect(await db.all(`SELECT * FROM ${name} WHERE id = 9`)).toEqual([]);
	});

	test('rejects a create in a singleton', async () => {
		await expect(client.write('settings', 'create', 's')).rejects.toThrow(/singleton/);
	});

	test('rejects an unknown collection, an unknown field and a missing key', async () => {
		await expect(client.write('comments', 'delete', 'a')).rejects.toThrow('"comments" is not in the local schema');

		await expect(client.write('notes', 'update', 'a', { secret: 1 })).rejects.toThrow(
			'"notes" has no local field "secret"',
		);

		await expect(client.write('notes', 'create', '')).rejects.toThrow('without its primary key');

		await client.push();
		expect(server.writes).toEqual([]);
	});

	test('queues nothing when the row cannot be stored', async () => {
		await expect(client.write('notes', 'update', 'a', { done: null })).rejects.toThrow(/NOT NULL/);

		await client.push();
		expect(server.writes).toEqual([]);
	});

	test('can be called while a pull is running', async () => {
		server.write('notes', { id: 'b', title: 'Edited on the server', done: true });

		await Promise.all([client.pull(), client.write('notes', 'update', 'a', { title: 'Mine' }), client.pull()]);

		expect(await notes()).toMatchObject([{ title: 'Mine' }, { title: 'Edited on the server' }]);
		expect(await statuses()).toEqual(['pending']);
	});
});

describe('while a pull is inside a transaction', () => {
	/** The test database, stopped after the first row stored in `notes` until `release` is called. */
	function pausingDriver() {
		let release!: () => void;
		let reached!: () => void;
		const released = new Promise<void>((resolve) => (release = resolve));
		const paused = new Promise<void>((resolve) => (reached = resolve));
		let pause = true;

		const driver: SqlDriver = {
			all: db.all,
			async exec(sql, params) {
				await db.exec(sql, params);

				if (pause && sql.startsWith('INSERT INTO "notes"')) {
					pause = false;
					reached();
					await released;
				}
			},
		};

		return { driver, paused, release };
	}

	test('write, failed and discard wait for it, and both changes are stored', async () => {
		const { driver, paused, release } = pausingDriver();
		const paged = sync({ db: driver });
		server.write('notes', { id: 'b', title: 'Theirs', done: true });

		const pull = paged.pull();
		await paused;

		const done: string[] = [];

		const calls = [
			pull.then(() => done.push('pull')),
			paged.write('notes', 'update', 'a', { title: 'Mine' }).then(() => done.push('write')),
			paged.failed().then(() => done.push('failed')),
			paged.discard(1).then(() => done.push('discard')),
		];

		const settled = Promise.all(calls);

		// A macrotask later, anything that did not wait would have finished.
		await new Promise((resolve) => setTimeout(resolve));
		expect(done).toEqual([]);

		release();
		await settled;

		// The pull goes on to its next request while the others run.
		expect(done.filter((name) => name !== 'pull')).toEqual(['write', 'failed', 'discard']);
		expect(await notes()).toMatchObject([{ title: 'Mine' }, { title: 'Theirs' }]);
		expect(await outbox()).toMatchObject([{ item_key: 'a', status: 'pending' }]);
	});
});

describe('push', () => {
	test('sends a create with its key, then removes the entry', async () => {
		await client.write('notes', 'create', 'c', { title: 'Third', done: false });

		await expect(client.push()).resolves.toEqual({ sent: 1, failed: 0, pending: 0, droppedFields: 0 });

		expect(server.writes).toEqual([
			{
				method: 'POST',
				path: '/items/notes',
				contentType: 'application/json',
				body: { id: 'c', title: 'Third', done: false },
			},
		]);

		expect(server.authorization.at(-1)).toBe('Bearer secret');
		expect(await outbox()).toEqual([]);

		await client.pull();
		expect(await note('c')).toMatchObject({ title: 'Third' });
	});

	test('sends an update', async () => {
		await client.write('notes', 'update', 'a', { title: 'Edited', tags: ['y'] });

		await expect(client.push()).resolves.toMatchObject({ sent: 1 });

		expect(server.writes).toMatchObject([
			{ method: 'PATCH', path: '/items/notes/a', body: { title: 'Edited', tags: ['y'] } },
		]);

		expect(server.item('notes', 'a')).toEqual({ id: 'a', title: 'Edited', done: false, tags: ['y'] });
		await client.pull();
		expect(await note('a')).toEqual({ id: 'a', title: 'Edited', done: 0, tags: '["y"]' });
	});

	test('sends a delete', async () => {
		await client.write('notes', 'delete', 'a');

		await expect(client.push()).resolves.toMatchObject({ sent: 1 });

		expect(server.writes).toEqual([{ method: 'DELETE', path: '/items/notes/a', contentType: null, body: undefined }]);
		expect(server.item('notes', 'a')).toBeUndefined();
		await client.pull();
		expect(await note('a')).toBeUndefined();
	});

	test('replays writes in the order they were made', async () => {
		await client.write('notes', 'create', 'c', { title: 'Third' });
		await client.write('notes', 'update', 'c', { title: 'Edited' });
		await client.write('notes', 'delete', 'c');

		await expect(client.push()).resolves.toMatchObject({ sent: 3 });

		expect(server.writes.map((write) => write.method)).toEqual(['POST', 'PATCH', 'DELETE']);
	});

	test('updates a singleton without a key in the path', async () => {
		server.write('settings', { id: 's', title: 'Site' });
		await client.pull();
		await client.write('settings', 'update', 's', { title: 'Renamed' });

		await expect(client.push()).resolves.toMatchObject({ sent: 1 });

		expect(server.writes).toMatchObject([{ method: 'PATCH', path: '/items/settings' }]);
		expect(server.item('settings', 's')).toMatchObject({ title: 'Renamed' });
	});

	test('encodes the key in the path', async () => {
		await client.write('notes', 'delete', 'a/b ?');
		rejectWrites(503);

		await client.push();

		expect(server.writes[0]!.path).toBe('/items/notes/a%2Fb%20%3F');
	});

	test('does nothing with an empty outbox', async () => {
		await expect(client.push()).resolves.toEqual({ sent: 0, failed: 0, pending: 0, droppedFields: 0 });

		expect(server.requests).toEqual([]);
	});

	test('sends a write once when pushes overlap', async () => {
		await client.write('notes', 'create', 'c');

		const reports = await Promise.all([client.push(), client.push()]);

		expect(reports.map((report) => report.sent)).toEqual([1, 0]);
		expect(server.writes).toHaveLength(1);
	});

	test('marks a rejected write as failed, refetches the row and goes on', async () => {
		await client.write('notes', 'update', 'a', { title: 'Invalid' });
		await client.write('notes', 'update', 'b', { title: 'Valid' });
		server.reject = (method, path) => (method === 'PATCH' && path.endsWith('/a') ? 422 : undefined);

		await expect(client.push()).resolves.toEqual({ sent: 1, failed: 1, pending: 0, droppedFields: 0 });

		expect(server.requests).toContain('/items/notes/a?fields=*');
		expect(await note('a')).toEqual({ id: 'a', title: 'First', done: 0, tags: '["x"]' });
		expect(server.item('notes', 'b')).toMatchObject({ title: 'Valid' });

		expect(await client.failed()).toEqual([
			{
				id: 1,
				collection: 'notes',
				action: 'update',
				key: 'a',
				values: { title: 'Invalid' },
				error: 'Rejected with status 422',
				createdAt: expect.any(String),
			},
		]);
	});

	test('restores a row whose delete was rejected', async () => {
		await client.write('notes', 'delete', 'a');
		rejectWrites(400);

		await expect(client.push()).resolves.toMatchObject({ failed: 1 });

		expect(await note('a')).toMatchObject({ title: 'First' });
		expect(await client.failed()).toMatchObject([{ action: 'delete', values: null }]);
	});

	test('deletes the local row when the refetch is forbidden', async () => {
		await client.write('notes', 'create', 'c', { title: 'Not allowed' });
		rejectWrites(403);

		await expect(client.push()).resolves.toMatchObject({ failed: 1, pending: 0 });

		expect(await note('c')).toBeUndefined();
		expect(await statuses()).toEqual(['failed']);
	});

	test('deletes the local row when the refetch finds nothing', async () => {
		await client.write('notes', 'update', 'a', { title: 'Edited' });
		server.reject = (method) => (method === 'GET' ? 404 : 403);

		await expect(client.push()).resolves.toMatchObject({ failed: 1 });

		expect(await note('a')).toBeUndefined();
	});

	test('keeps the local edit of a later pending write when an earlier one is rejected', async () => {
		await client.write('notes', 'update', 'a', { title: 'Invalid' });
		await client.write('notes', 'update', 'a', { title: 'Later' });
		let patches = 0;
		server.reject = (method) => (method === 'PATCH' ? [422, 503][patches++] : undefined);

		await expect(client.push()).resolves.toMatchObject({ failed: 1, pending: 1 });

		expect(await note('a')).toMatchObject({ title: 'Later' });
	});

	test.each([401, 408, 429, 500, 503])('stops at status %i and retries on the next push', async (status) => {
		await client.write('notes', 'update', 'a', { title: 'One' });
		await client.write('notes', 'update', 'b', { title: 'Two' });
		rejectWrites(status);

		await expect(client.push()).resolves.toEqual({ sent: 0, failed: 0, pending: 2, droppedFields: 0 });

		expect(server.writes).toHaveLength(1);
		expect(await statuses()).toEqual(['pending', 'pending']);
		expect(await note('a')).toMatchObject({ title: 'One' });

		server.reject = undefined;
		await expect(client.push()).resolves.toMatchObject({ sent: 2, pending: 0 });
	});

	test('stops at a network error', async () => {
		await client.write('notes', 'update', 'a', { title: 'One' });
		await client.write('notes', 'update', 'b', { title: 'Two' });

		server.onRequest = () => {
			throw new Error('offline');
		};

		await expect(client.push()).resolves.toMatchObject({ sent: 0, failed: 0, pending: 2 });
		expect(server.writes).toHaveLength(1);
	});

	test('reports what was sent before it stopped', async () => {
		await client.write('notes', 'update', 'a', { title: 'One' });
		await client.write('notes', 'update', 'b', { title: 'Two' });
		server.reject = (_method, path) => (path.endsWith('/b') ? 503 : undefined);

		await expect(client.push()).resolves.toMatchObject({ sent: 1, pending: 1 });
	});

	test('keeps a rejected write pending while the item cannot be refetched', async () => {
		await client.write('notes', 'update', 'a', { title: 'Invalid' });
		server.reject = (method) => (method === 'GET' ? 503 : 422);

		await expect(client.push()).resolves.toEqual({ sent: 0, failed: 0, pending: 1, droppedFields: 0 });

		expect(await note('a')).toMatchObject({ title: 'Invalid' });
		rejectWrites(422);
		await expect(client.push()).resolves.toMatchObject({ failed: 1, pending: 0 });
		expect(await note('a')).toMatchObject({ title: 'First' });
	});

	test('uses a generic message when the error response has none', async () => {
		await client.write('notes', 'delete', 'a');

		const fetch: typeof globalThis.fetch = async (input, init) =>
			init?.method === 'DELETE' ? new Response('nope', { status: 400 }) : server.fetch(input, init);

		await sync({ fetch }).push();

		expect(await client.failed()).toMatchObject([{ error: 'DELETE /items/notes/a failed with status 400' }]);
	});
});

describe('push after a schema change', () => {
	async function upgrade(next: LocalSchema) {
		await migrate(db, next, await hashSchema(next));
		return sync({ schema: next });
	}

	test('drops the fields that are gone and counts them', async () => {
		await client.write('notes', 'create', 'c', { title: 'Third', tags: ['y'] });
		await client.write('notes', 'update', 'a', { tags: ['y'] });
		const next = await upgrade(schema(uuidCollection('notes')));

		await expect(next.push()).resolves.toEqual({ sent: 2, failed: 0, pending: 0, droppedFields: 2 });

		expect(server.writes.map((write) => write.body)).toEqual([{ id: 'c', title: 'Third' }, {}]);
	});

	test('fails a write to a collection that is gone', async () => {
		await client.write('notes', 'delete', 'a');
		const next = await upgrade(schema(collection('articles', [field('title')])));

		await expect(next.push()).resolves.toMatchObject({ sent: 0, failed: 1, pending: 0 });

		expect(server.writes).toEqual([]);
		expect(await next.failed()).toMatchObject([{ error: 'Collection "notes" is no longer in the local schema' }]);
	});

	test('keeps the outbox through a migration', async () => {
		await client.write('notes', 'delete', 'a');
		await upgrade(schema(collection('articles')));

		expect(await statuses()).toEqual(['pending']);
	});
});

describe('pull with writes queued', () => {
	test('keeps local rows with a pending write, and updates them once it is pushed', async () => {
		await client.write('notes', 'update', 'a', { title: 'Mine' });
		await client.write('notes', 'delete', 'b');
		server.write('notes', { id: 'a', title: 'Theirs', done: true, tags: null });
		server.write('notes', { id: 'b', title: 'Theirs too', done: true, tags: null });

		await expect(client.pull()).resolves.toMatchObject({ changes: 0 });

		expect(await notes()).toEqual([{ id: 'a', title: 'Mine', done: 0, tags: '["x"]' }]);

		await client.push();
		await client.pull();

		expect(await notes()).toEqual([{ id: 'a', title: 'Mine', done: 1, tags: null }]);
	});

	test('keeps a row with a pending write that the server deleted', async () => {
		await client.write('notes', 'update', 'a', { title: 'Mine' });
		server.remove('notes', 'a');

		await expect(client.pull()).resolves.toMatchObject({ changes: 0, deletes: 0 });

		expect(await note('a')).toMatchObject({ title: 'Mine' });
	});

	test('protects the key in its own collection only', async () => {
		await client.write('notes', 'update', '1', { title: 'Mine' });
		server.write('articles', { id: 1, title: 'Theirs' });

		await client.pull();

		expect(await db.all('SELECT * FROM articles')).toEqual([{ id: 1, title: 'Theirs' }]);
	});

	test('keeps pending rows through an initial sync', async () => {
		await client.write('notes', 'create', 'c', { title: 'Not sent yet' });
		await client.write('notes', 'update', 'a', { title: 'Mine' });
		await client.write('notes', 'delete', 'b');
		await db.exec(`DELETE FROM _meta WHERE key LIKE 'cursor:%'`);

		await client.pull();

		expect(await notes()).toMatchObject([
			{ id: 'a', title: 'Mine' },
			{ id: 'c', title: 'Not sent yet' },
		]);
	});

	test('overwrites the row of a failed write', async () => {
		await client.write('notes', 'update', 'a', { title: 'Mine' });
		await db.exec(`UPDATE _outbox SET status = 'failed'`);
		server.write('notes', { id: 'a', title: 'Theirs', done: false });

		await client.pull();

		expect(await note('a')).toMatchObject({ title: 'Theirs' });
	});

	test('removes the row of a failed create in an initial sync', async () => {
		await client.write('notes', 'create', 'c');
		await db.exec(`UPDATE _outbox SET status = 'failed'`);
		await db.exec(`DELETE FROM _meta WHERE key LIKE 'cursor:%'`);

		await client.pull();

		expect(await note('c')).toBeUndefined();
	});
});

describe('failed and discard', () => {
	test('are empty before the first write', async () => {
		db = createMemoryDriver();

		await expect(sync().failed()).resolves.toEqual([]);
		await expect(sync().discard(1)).resolves.toBeUndefined();
	});

	test('discard removes a failed entry and never a pending one', async () => {
		await client.write('notes', 'delete', 'a');
		await client.write('notes', 'delete', 'b');

		server.reject = (method, path) => {
			if (method === 'GET') return undefined;
			return path.endsWith('/a') ? 400 : 503;
		};

		await client.push();

		for (const id of [1, 2]) await client.discard(id);

		expect(await client.failed()).toEqual([]);
		expect(await outbox()).toMatchObject([{ id: 2, status: 'pending' }]);
	});
});
