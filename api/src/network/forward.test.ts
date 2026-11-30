import type { AddressInfo } from 'node:net';
import { ForbiddenError } from '@directus/errors';
import type { Accountability, SchemaOverview } from '@directus/types';
import express, { type ErrorRequestHandler } from 'express';
import knex, { type Knex } from 'knex';
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import getDatabase from '../database/index.js';
import { up as upLog } from '../database/migrations/20261129A-add-sync-log.js';
import { up as upOwnership } from '../database/migrations/20261129B-add-sync-ownership.js';
import { up } from '../database/migrations/20261129C-add-network-replication.js';
import { nodeId, recordOwner } from '../local-first/node.js';
import { validateAccess } from '../permissions/modules/validate-access/validate-access.js';
import { applyChange } from './apply.js';
import { PeerUnreachableError, requestPeer } from './client.js';
import { forwardingRouter } from './forward.js';
import { flushOutbox } from './outbox.js';
import { FORWARDED_NODE_HEADER, FORWARDED_USER_HEADER } from './send.js';

const OWNER = 'node-b';
const STRANGER = 'node-z';

vi.mock('@directus/env', () => ({
	useEnv: () => ({ NETWORK_TARGET: 'node', NETWORK_PEERS: [{ id: 'node-b', url: 'http://b.test', token: 'tb' }] }),
}));

vi.mock('../database/index.js');
vi.mock('./apply.js');
vi.mock('../permissions/modules/validate-access/validate-access.js');
vi.mock('../logger/index.js', () => ({ useLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn() }) }));

vi.mock('./client.js', async (original) => ({
	...(await original<typeof import('./client.js')>()),
	requestPeer: vi.fn(),
}));

vi.mock('../local-first/read.js', () => ({
	targetProjections: async () => new Map([['node', { fields: new Map([['notes', ['id', 'title']]]) }]]),
}));

vi.mock('../services/items.js', () => ({
	ItemsService: vi.fn(() => ({ readOne: async (key: string) => ({ id: key, title: 'as read here' }) })),
}));

vi.mock('../middleware/respond.js', () => ({
	respond: (_req: express.Request, res: express.Response) =>
		res.locals['payload'] ? res.json(res.locals['payload']) : res.status(204).end(),
}));

const schema = {
	collections: {
		notes: { primary: 'id', fields: { id: { sync: ['node'] }, title: { sync: ['node'] } } },
		local: { primary: 'id', fields: { id: { sync: [] } } },
	},
} as unknown as SchemaOverview;

const user = { user: 'user-1', role: 'r', roles: ['r'], admin: false, app: true, ip: null } as Accountability;

let db: Knex;
let base: string;
let server: ReturnType<express.Express['listen']>;

const owner = (status: number, body: unknown = null) =>
	vi.mocked(requestPeer).mockResolvedValue({ status, body: body as any });

const call = async (method: string, path: string, body?: unknown) => {
	const response = await fetch(base + path, {
		method,
		headers: { 'Content-Type': 'application/json' },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});

	const text = await response.text();
	return { status: response.status, body: text ? JSON.parse(text) : null };
};

beforeAll(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await upLog(db);
	await upOwnership(db);
	await up(db);
	vi.mocked(getDatabase).mockReturnValue(db);

	const app = express();
	app.use(express.json());

	app.use((req, _res, next) => {
		req.schema = schema;
		req.accountability = user;
		req.sanitizedQuery = {};
		next();
	});

	app.use('/items', forwardingRouter(), (_req, res) => res.json({ handled: 'locally' }));

	app.use(((error, _req, res, _next) => {
		res.status(error.status ?? 500).json({ errors: [{ message: error.message, code: error.code }] });
	}) as ErrorRequestHandler);

	server = app.listen(0);
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
	vi.mocked(requestPeer).mockReset();
	vi.mocked(applyChange).mockReset().mockResolvedValue();
	vi.mocked(validateAccess).mockReset().mockResolvedValue();
	await db('directus_network_outbox').delete();
	await db('directus_sync_rows').delete();
	await recordOwner(db, 'notes', 'theirs', OWNER, { replace: false });
	await recordOwner(db, 'notes', 'strangers', STRANGER, { replace: false });
	await recordOwner(db, 'notes', 'mine', await nodeId(), { replace: false });
});

afterAll(async () => {
	server.close();
	await db.destroy();
});

describe('forwarding writes to the owner', () => {
	test('the owner accepts: its row is applied here as replication, the caller gets the row as read here', async () => {
		owner(200, { data: { id: 'theirs', title: 'Edited', internal: 'not replicated' } });

		expect(await call('PATCH', '/items/notes/theirs', { title: 'Edited' })).toEqual({
			status: 200,
			body: { data: { id: 'theirs', title: 'as read here' } },
		});

		const [peer, method, path, request] = vi.mocked(requestPeer).mock.calls[0]!;
		expect([peer.id, method, path]).toEqual([OWNER, 'PATCH', '/items/notes/theirs']);
		expect(request).toMatchObject({ body: { title: 'Edited' }, query: { fields: '*' } });
		expect(request?.headers).toEqual({ [FORWARDED_NODE_HEADER]: await nodeId(), [FORWARDED_USER_HEADER]: 'user-1' });

		expect(vi.mocked(applyChange).mock.calls[0]![2]).toEqual({
			collection: 'notes',
			key: 'theirs',
			action: 'upsert',
			item: { id: 'theirs', title: 'Edited' },
			origin: OWNER,
		});
	});

	test('a delete the owner accepts is applied here as a delete', async () => {
		owner(204);

		expect(await call('DELETE', '/items/notes/theirs')).toEqual({ status: 204, body: null });
		expect(vi.mocked(applyChange).mock.calls[0]![2]).toMatchObject({ action: 'delete', origin: OWNER });
	});

	test.each([403, 422])('the owner refuses with %i: the caller gets that error, nothing is applied', async (status) => {
		const errors = { errors: [{ message: 'no', extensions: { code: 'FORBIDDEN' } }] };
		owner(status, errors);

		expect(await call('PATCH', '/items/notes/theirs', { title: 'x' })).toEqual({ status, body: errors });
		expect(applyChange).not.toHaveBeenCalled();
		expect(await db('directus_network_outbox').count('* as count').first()).toEqual({ count: 0 });
	});

	test('the owner is unreachable: the write waits in the outbox, the caller gets a 202', async () => {
		vi.mocked(requestPeer).mockRejectedValue(new PeerUnreachableError('down'));

		const answer = await call('PATCH', '/items/notes/theirs', { title: 'Later' });

		expect(answer.status).toBe(202);
		expect(answer.body.queued.owner).toBe(OWNER);
		expect(applyChange).not.toHaveBeenCalled();

		expect(
			await db('directus_network_outbox').select('owner', 'action', 'item_key', 'payload', 'user', 'error'),
		).toEqual([
			{
				owner: OWNER,
				action: 'update',
				item_key: 'theirs',
				payload: '{"title":"Later"}',
				user: 'user-1',
				error: null,
			},
		]);

		// A later write waits behind it, without trying the owner first
		vi.mocked(requestPeer).mockReset();
		expect((await call('DELETE', '/items/notes/theirs')).status).toBe(202);
		expect(requestPeer).not.toHaveBeenCalled();
	});

	test("checks the writer's own permissions here before forwarding", async () => {
		vi.mocked(validateAccess).mockRejectedValue(new ForbiddenError());

		expect((await call('PATCH', '/items/notes/theirs', { title: 'x' })).status).toBe(403);
		expect(requestPeer).not.toHaveBeenCalled();

		expect(vi.mocked(validateAccess).mock.calls[0]![0]).toMatchObject({
			action: 'update',
			collection: 'notes',
			primaryKeys: ['theirs'],
			fields: ['title'],
		});
	});

	test('a create of a key a peer owns is forwarded as a POST', async () => {
		owner(200, { data: { id: 'theirs', title: 'Dup' } });

		expect((await call('POST', '/items/notes', { id: 'theirs', title: 'Dup' })).status).toBe(200);
		expect(vi.mocked(requestPeer).mock.calls[0]!.slice(1, 3)).toEqual(['POST', '/items/notes']);
	});

	test.each([
		['a row this node owns', 'PATCH', '/items/notes/mine'],
		['a row owned by a node that is not a peer', 'PATCH', '/items/notes/strangers'],
		['a row without a recorded owner', 'DELETE', '/items/notes/new'],
		['a collection with no synced field', 'PATCH', '/items/local/theirs'],
		['a new row', 'POST', '/items/notes'],
		['a batch', 'PATCH', '/items/notes'],
	])('leaves %s to the items controller', async (_name, method, path) => {
		expect(await call(method, path, { title: 'x' })).toEqual({ status: 200, body: { handled: 'locally' } });
		expect(requestPeer).not.toHaveBeenCalled();
	});

	test('never forwards a write that was forwarded to it', async () => {
		const response = await fetch(`${base}/items/notes/theirs`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json', [FORWARDED_NODE_HEADER]: 'node-c' },
			body: '{}',
		});

		expect(await response.json()).toEqual({ handled: 'locally' });
		expect(requestPeer).not.toHaveBeenCalled();
	});
});

describe('flushOutbox', () => {
	const peers = new Map([[OWNER, { id: OWNER, url: 'http://b.test', token: 'tb' }]]);
	const context = async () => ({ knex: db, schema, self: await nodeId(), fields: async () => ['id', 'title'] });

	async function queue(...titles: string[]) {
		vi.mocked(requestPeer).mockRejectedValue(new PeerUnreachableError('down'));
		for (const title of titles) await call('PATCH', '/items/notes/theirs', { title });
		vi.mocked(requestPeer).mockReset();
	}

	test('sends waiting writes in order once the owner is back, and applies them here', async () => {
		await queue('one', 'two');
		owner(200, { data: { id: 'theirs', title: 'two' } });

		expect(await flushOutbox(peers, await context())).toEqual({ sent: 2, failed: 0 });

		expect(vi.mocked(requestPeer).mock.calls.map(([, , , request]) => request?.body)).toEqual([
			{ title: 'one' },
			{ title: 'two' },
		]);

		expect(applyChange).toHaveBeenCalledTimes(2);
		expect(await db('directus_network_outbox').count('* as count').first()).toEqual({ count: 0 });
	});

	test('an owner still down keeps every write waiting', async () => {
		await queue('one', 'two');
		vi.mocked(requestPeer).mockRejectedValue(new PeerUnreachableError('down'));

		expect(await flushOutbox(peers, await context())).toEqual({ sent: 0, failed: 0 });
		expect(requestPeer).toHaveBeenCalledTimes(1);
		expect(await db('directus_network_outbox').whereNull('error').count('* as count').first()).toEqual({ count: 2 });
	});

	test('a write the owner refuses is marked failed and not sent again; the next one goes', async () => {
		await queue('bad', 'good');

		vi.mocked(requestPeer)
			.mockResolvedValueOnce({ status: 400, body: { errors: [{ message: 'invalid' }] } })
			.mockResolvedValueOnce({ status: 200, body: { data: { id: 'theirs', title: 'good' } } });

		expect(await flushOutbox(peers, await context())).toEqual({ sent: 1, failed: 1 });

		expect(await db('directus_network_outbox').select('payload', 'error')).toEqual([
			{ payload: '{"title":"bad"}', error: '{"errors":[{"message":"invalid"}]}' },
		]);

		vi.mocked(requestPeer).mockReset();
		expect(await flushOutbox(peers, await context())).toEqual({ sent: 0, failed: 0 });
		expect(requestPeer).not.toHaveBeenCalled();
	});
});
