import type { SchemaOverview } from '@directus/types';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { up } from '../database/migrations/20261129C-add-network-replication.js';
import type { Change, ChangesPage } from '../local-first/changes.js';
import type { RowsPage } from '../local-first/rows.js';
import type { ReplicatedChange } from './apply.js';
import { readCursor } from './cursors.js';
import { type PullContext, pullPeer } from './pull.js';

const SELF = 'node-a';
const peer = { id: 'node-b', url: 'http://b.test', token: 't' };

const schema = { collections: { notes: { primary: 'id', fields: {} } } } as unknown as SchemaOverview;

let db: Knex;
let applied: ReplicatedChange[];
let requests: string[];

/** A fake peer: `rows` for the initial sync, `log` as its changes feed with `head` as its last seq */
function fakePeer({ rows = [], log = [] }: { rows?: Record<string, unknown>[]; log?: Change[] }) {
	return vi.fn(async (_peer: unknown, path: string, query: Record<string, unknown> = {}) => {
		const sent = Object.entries(query).filter(([, value]) => value !== undefined) as [string, string][];
		requests.push(`${path}?${new URLSearchParams(sent)}`);

		if (path.includes('/rows/')) {
			const after = query['after'] === undefined ? 0 : Number(query['after']);
			const page = rows.slice(after, after + 2);

			return { items: page, next: String(after + page.length), more: after + 2 < rows.length } satisfies RowsPage;
		}

		const head = log.at(-1)?.seq ?? 0;

		if (query['since'] === undefined) return { next: head, changes: [], more: false } as unknown as ChangesPage;

		const changes = log.filter((change) => change.seq > Number(query['since'])).slice(0, 2);

		return {
			changes,
			next: changes.at(-1)?.seq ?? Number(query['since']),
			more: log.some((change) => change.seq > (changes.at(-1)?.seq ?? Infinity)),
		} as ChangesPage;
	});
}

const change = (seq: number, key: string, origin = peer.id, action: 'upsert' | 'delete' = 'upsert'): Change => ({
	seq,
	collection: 'notes',
	key,
	action,
	item: action === 'upsert' ? { id: key, title: `v${seq}` } : null,
	origin,
	owner: origin,
});

function context(get: ReturnType<typeof fakePeer>): PullContext {
	return {
		knex: db,
		schema,
		self: SELF,
		target: 'node',
		collections: ['notes'],
		get: get as unknown as NonNullable<PullContext['get']>,
		apply: async (_trx, _schema, change) => void applied.push(change),
	};
}

beforeEach(async () => {
	db = knex({ client: 'sqlite3', connection: { filename: ':memory:' }, useNullAsDefault: true });
	await up(db);
	applied = [];
	requests = [];
});

afterEach(async () => {
	await db.destroy();
});

describe('pullPeer', () => {
	test('initial sync: head first, then the rows the peer owns, then changes since that head', async () => {
		const get = fakePeer({
			rows: [{ id: 'r1' }, { id: 'r2' }, { id: 'r3' }],
			log: [change(1, 'r1'), change(2, 'r2')],
		});

		expect(await pullPeer(peer, context(get))).toBe(3);

		expect(requests).toEqual([
			'/local-first/node/changes?origin=node-b',
			'/local-first/node/rows/notes?owner=node-b&limit=500',
			'/local-first/node/rows/notes?owner=node-b&after=2&limit=500',
			'/local-first/node/changes?since=2&origin=node-b&limit=500',
		]);

		expect(applied.map(({ key, action, origin }) => `${key}:${action}:${origin}`)).toEqual([
			'r1:upsert:node-b',
			'r2:upsert:node-b',
			'r3:upsert:node-b',
		]);

		expect(await readCursor(db, peer.id)).toBe(2);
	});

	test('incremental: follows the changes feed from the stored cursor, page by page', async () => {
		await db('directus_network_cursors').insert({ peer: peer.id, seq: 1 });

		const get = fakePeer({
			log: [change(1, 'r1'), change(2, 'r1'), change(3, 'r2', peer.id, 'delete'), change(4, 'r3')],
		});

		expect(await pullPeer(peer, context(get))).toBe(3);
		expect(requests.every((request) => request.includes('/changes?since='))).toBe(true);
		expect(applied.map(({ key, action }) => `${key}:${action}`)).toEqual(['r1:upsert', 'r2:delete', 'r3:upsert']);
		expect(applied[0]!.item).toEqual({ id: 'r1', title: 'v2' });
		expect(await readCursor(db, peer.id)).toBe(4);

		// Nothing new: nothing applied, the cursor stays
		applied = [];
		expect(await pullPeer(peer, context(get))).toBe(0);
		expect(await readCursor(db, peer.id)).toBe(4);
	});

	test('skips our own changes echoed back, but moves past them', async () => {
		await db('directus_network_cursors').insert({ peer: peer.id, seq: 0 });

		const get = fakePeer({ log: [change(1, 'mine', SELF), change(2, 'theirs')] });

		expect(await pullPeer(peer, context(get))).toBe(1);
		expect(applied.map((entry) => entry.key)).toEqual(['theirs']);
		expect(await readCursor(db, peer.id)).toBe(2);
	});

	test('keeps the cursor of the last page applied, so a failed page is pulled again', async () => {
		await db('directus_network_cursors').insert({ peer: peer.id, seq: 0 });

		const get = fakePeer({ log: [change(1, 'r1'), change(2, 'r2'), change(3, 'r3'), change(4, 'r4')] });
		const failing = context(get);

		failing.apply = async (_trx, _schema, entry) => {
			if (entry.key === 'r3') throw new Error('no');
			applied.push(entry);
		};

		await expect(pullPeer(peer, failing)).rejects.toThrow('no');
		expect(await readCursor(db, peer.id)).toBe(2);

		applied = [];
		await pullPeer(peer, context(get));
		expect(applied.map((entry) => entry.key)).toEqual(['r3', 'r4']);
		expect(await readCursor(db, peer.id)).toBe(4);
	});

	test('an initial sync that fails stores no cursor, so it starts over', async () => {
		const get = fakePeer({ rows: [{ id: 'r1' }] });
		const failing = context(get);
		failing.apply = async () => Promise.reject(new Error('no'));

		await expect(pullPeer(peer, failing)).rejects.toThrow('no');
		expect(await readCursor(db, peer.id)).toBeUndefined();
	});
});
