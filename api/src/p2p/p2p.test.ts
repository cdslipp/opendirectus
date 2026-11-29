import { hashSchema } from '@directus/local-first';
import type { Snapshot, SnapshotField } from '@directus/types';
import { Endpoint, EndpointAddr, RelayMode, SecretKey } from '@number0/iroh';
import knex, { type Knex } from 'knex';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { down, up } from '../database/migrations/20261126B-add-p2p-log.js';
import { IrohRouter } from '../iroh/lib/router.js';
import { readFrame, writeFrame } from './lib/framing.js';
import { P2PLogStore } from './lib/log.js';
import { buildProjection, type P2PProjection } from './lib/projection.js';
import { type P2PCollectionProvider, P2PServer } from './lib/server.js';
import { canonicalJson, signPayload, verifyPayload } from './lib/sign.js';
import {
	DEFAULT_P2P_ALPN,
	type P2PCaughtUpMessage,
	type P2PDeltaMessage,
	type P2PErrorMessage,
	type P2PManifestMessage,
	type P2PSnapshotMessage,
} from './types.js';

describe('P2P signing & canonical JSON', () => {
	test('canonicalJson sorts keys recursively regardless of insertion order', () => {
		const a = canonicalJson({ z: 1, a: { d: 4, b: 2 }, list: [{ y: 1, x: 2 }] });
		const b = canonicalJson({ a: { b: 2, d: 4 }, list: [{ x: 2, y: 1 }], z: 1 });

		expect(a).toBe(b);
		expect(a).toBe('{"a":{"b":2,"d":4},"list":[{"x":2,"y":1}],"z":1}');
	});

	test('canonicalJson serializes Dates as their ISO string form', () => {
		const withDate = canonicalJson({ id: 1, updated_at: new Date('2026-01-02T03:04:05.678Z') });
		const withString = canonicalJson({ id: 1, updated_at: '2026-01-02T03:04:05.678Z' });

		expect(withDate).toBe(withString);
		expect(withDate).toBe('{"id":1,"updated_at":"2026-01-02T03:04:05.678Z"}');
	});

	test('canonicalJson serializes bigints as decimal strings', () => {
		expect(canonicalJson(123n)).toBe('"123"');
		expect(canonicalJson({ seq: 123n })).toBe('{"seq":"123"}');
	});

	test('Signs payloads containing Dates and verifies after a JSON round trip', async () => {
		const rootKey = SecretKey.generate();

		const payload = {
			type: 'delta',
			seq: 1,
			collection: 'articles',
			item: { id: '1', updated_at: new Date('2026-01-02T03:04:05.678Z') },
		};

		const signed = { ...payload, auth: signPayload(rootKey, payload) };
		const roundTripped = JSON.parse(JSON.stringify(signed)) as Record<string, unknown>;

		expect(await verifyPayload(roundTripped, rootKey.public().toString())).toBe(true);
	});

	test('Signs and verifies payloads, rejecting tampering and wrong issuers', async () => {
		const rootKey = SecretKey.generate();
		const otherKey = SecretKey.generate();
		const payload = { type: 'delta', seq: 1, collection: 'articles', item: { id: '1', title: 'Hello' } };

		const signed = { ...payload, auth: signPayload(rootKey, payload) };

		expect(await verifyPayload(signed, rootKey.public().toString())).toBe(true);
		expect(await verifyPayload(signed, otherKey.public().toString())).toBe(false);
		expect(await verifyPayload({ ...signed, seq: 2 }, rootKey.public().toString())).toBe(false);
	});
});

function snapshotField(collection: string, field: string, sync: string[] | null, primary = false): SnapshotField {
	return {
		collection,
		field,
		type: 'string',
		meta: { collection, field, sync },
		schema: { is_primary_key: primary, is_nullable: !primary, default_value: null, has_auto_increment: false },
	} as unknown as SnapshotField;
}

/** `articles` syncs `title` to `admin` but not `secret`; `drafts` is public but syncs nothing. */
const schemaSnapshot = {
	version: 1,
	directus: '0.0.0',
	vendor: 'sqlite',
	collections: [],
	fields: [
		snapshotField('articles', 'id', null, true),
		snapshotField('articles', 'title', ['admin']),
		snapshotField('articles', 'secret', null),
		snapshotField('drafts', 'id', null, true),
		snapshotField('drafts', 'body', ['app']),
	],
	systemFields: [],
	relations: [],
} as Snapshot;

describe('P2PLogStore & P2PServer over real iroh QUIC', () => {
	let db: Knex;
	let rootKey: SecretKey;
	let log: P2PLogStore;
	let serverEndpoint: Endpoint;
	let clientEndpoint: Endpoint;
	let router: IrohRouter;
	let server: P2PServer;
	let provider: P2PCollectionProvider;
	let projection: P2PProjection;

	beforeEach(async () => {
		db = knex({
			client: 'sqlite3',
			connection: { filename: ':memory:' },
			useNullAsDefault: true,
		});

		await up(db);

		await db.schema.createTable('articles', (table) => {
			table.string('id').primary();
			table.string('title').notNullable();
			table.string('secret');
		});

		await db('articles').insert([
			{ id: '1', title: 'First post', secret: 'hidden' },
			{ id: '2', title: 'Second post', secret: 'hidden' },
		]);

		projection = await buildProjection(schemaSnapshot, 'admin', ['articles', 'drafts', 'directus_users']);

		rootKey = SecretKey.generate();
		log = new P2PLogStore(db, rootKey);

		provider = {
			async getExport() {
				// `directus_users` must be refused even if a provider lists it
				const collections = [...projection.fields.keys(), 'directus_users'];
				return { schema: projection.schema, hash: projection.hash, collections };
			},
			async readAll(collection) {
				const fields = projection.fields.get(collection) ?? [];
				return (await db(collection).select(fields).orderBy('id', 'asc')) as Record<string, unknown>[];
			},
		};

		server = new P2PServer({
			log,
			secretKey: rootKey,
			provider,
		});

		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));
		serverEndpoint = await Endpoint.bind({ secretKey: rootKey.toBytes(), alpns: [alpnBytes] }, RelayMode.disabled());
		clientEndpoint = await Endpoint.bind({}, RelayMode.disabled());

		router = new IrohRouter(serverEndpoint);
		router.register(DEFAULT_P2P_ALPN, (connection) => server.handleConnection(connection));
	});

	afterEach(async () => {
		router.stop();
		await server.destroy();
		await clientEndpoint.close();
		await serverEndpoint.close();
		await down(db);
		await db.destroy();
	});

	function serverAddr(): EndpointAddr {
		const addrs = serverEndpoint
			.boundSockets()
			.filter((s) => s.startsWith('0.0.0.0:'))
			.map((s) => `127.0.0.1:${s.split(':').pop()}`);

		return new EndpointAddr(serverEndpoint.id(), null, addrs);
	}

	function deferred<T>(): {
		promise: Promise<T>;
		resolve: (value: T) => void;
		reject: (reason?: unknown) => void;
	} {
		let resolve!: (value: T) => void;
		let reject!: (reason?: unknown) => void;

		const promise = new Promise<T>((res, rej) => {
			resolve = res;
			reject = rej;
		});

		return { promise, resolve, reject };
	}

	function isDeltaMessage(message: unknown): message is P2PDeltaMessage {
		return typeof message === 'object' && message !== null && (message as { type?: string }).type === 'delta';
	}

	test('Streams verified manifest, initial snapshot, live deltas, and cursor catch-up', async () => {
		const rootIssuer = rootKey.public().toString();
		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));

		// 1. Connect as a community node and complete hello -> manifest
		const conn1 = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream1 = await conn1.openBi();

		await writeFrame(stream1.send, { type: 'hello', version: 1 });
		const manifest = await readFrame<P2PManifestMessage>(stream1.recv);

		expect(manifest.type).toBe('manifest');
		expect(manifest.collections).toEqual([{ name: 'articles', primary_key: 'id', latest_seq: 0 }]);
		expect(manifest.schema).toEqual(projection.schema);
		expect(manifest.schema.collections.map((c) => c.collection)).toEqual(['articles']);
		expect(manifest.schema_hash).toBe(await hashSchema(manifest.schema));
		expect(await verifyPayload(manifest as unknown as Record<string, unknown>, rootIssuer)).toBe(true);

		const tampered = { ...manifest, schema_hash: '0'.repeat(64) };
		expect(await verifyPayload(tampered as unknown as Record<string, unknown>, rootIssuer)).toBe(false);

		// 2. System tables are never exposed even if listed in config
		await writeFrame(stream1.send, { type: 'sync', collection: 'directus_users', since_seq: 0 });
		const errMsg = await readFrame<P2PErrorMessage>(stream1.recv);
		expect(errMsg).toMatchObject({ type: 'error', code: 'UNKNOWN_COLLECTION' });

		// A public collection with no synced fields is not exported either
		await writeFrame(stream1.send, { type: 'sync', collection: 'drafts', since_seq: 0 });
		const draftsErr = await readFrame<P2PErrorMessage>(stream1.recv);
		expect(draftsErr).toMatchObject({ type: 'error', code: 'UNKNOWN_COLLECTION' });

		// 3. Initial snapshot sync (since_seq = 0)
		await writeFrame(stream1.send, { type: 'sync', collection: 'articles', since_seq: 0 });
		const snapshot = await readFrame<P2PSnapshotMessage>(stream1.recv);
		const caughtUp1 = await readFrame<P2PCaughtUpMessage>(stream1.recv);

		expect(snapshot.type).toBe('snapshot');

		// Only projected fields: `secret` is in the table but not synced to the target
		expect(snapshot.items).toEqual([
			{ id: '1', title: 'First post' },
			{ id: '2', title: 'Second post' },
		]);

		expect(await verifyPayload(snapshot as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(caughtUp1).toEqual({ type: 'caught_up', collection: 'articles', seq: 0 });

		// 4. Live delta push while connected
		const liveDelta = await log.append({
			collection: 'articles',
			action: 'create',
			key: '3',
			item: { id: '3', title: 'Live post' },
		});

		await server.broadcast(liveDelta);

		const receivedLive = await readFrame<P2PDeltaMessage>(stream1.recv);
		expect(receivedLive).toEqual(liveDelta);
		expect(await verifyPayload(receivedLive as unknown as Record<string, unknown>, rootIssuer)).toBe(true);

		conn1.close(0n, []);

		// 5. While offline, two more writes occur (update + delete)
		const missed1 = await log.append({
			collection: 'articles',
			action: 'update',
			key: '3',
			item: { id: '3', title: 'Edited while offline' },
		});

		const missed2 = await log.append({
			collection: 'articles',
			action: 'delete',
			key: '1',
			item: null,
		});

		// 6. Reconnect with cursor since_seq = liveDelta.seq and catch up cleanly
		const conn2 = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream2 = await conn2.openBi();

		await writeFrame(stream2.send, { type: 'sync', collection: 'articles', since_seq: liveDelta.seq });

		const replay1 = await readFrame<P2PDeltaMessage>(stream2.recv);
		const replay2 = await readFrame<P2PDeltaMessage>(stream2.recv);
		const caughtUp2 = await readFrame<P2PCaughtUpMessage>(stream2.recv);

		expect(replay1).toEqual(missed1);
		expect(replay2).toEqual(missed2);
		expect(await verifyPayload(replay1 as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(await verifyPayload(replay2 as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(caughtUp2).toEqual({ type: 'caught_up', collection: 'articles', seq: missed2.seq });

		conn2.close(0n, []);
	});

	test('delta broadcast while readAll is in flight is delivered after the snapshot', async () => {
		const rootIssuer = rootKey.public().toString();
		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));
		const readAllDeferred = deferred<Record<string, unknown>[]>();
		const readAllStarted = deferred<void>();

		provider.readAll = async () => {
			readAllStarted.resolve();
			return readAllDeferred.promise;
		};

		const conn = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream = await conn.openBi();

		await writeFrame(stream.send, { type: 'hello', version: 1 });
		await readFrame<P2PManifestMessage>(stream.recv);

		await writeFrame(stream.send, { type: 'sync', collection: 'articles', since_seq: 0 });
		await readAllStarted.promise;

		const bufferedDelta = await log.append({
			collection: 'articles',
			action: 'create',
			key: '3',
			item: { id: '3', title: 'Buffered post' },
		});

		await server.broadcast(bufferedDelta);

		readAllDeferred.resolve([
			{ id: '1', title: 'First post' },
			{ id: '2', title: 'Second post' },
		]);

		const snapshot = await readFrame<P2PSnapshotMessage>(stream.recv);
		const flushedDelta = await readFrame<P2PDeltaMessage>(stream.recv);
		const caughtUp = await readFrame<P2PCaughtUpMessage>(stream.recv);

		expect(snapshot).toMatchObject({ type: 'snapshot', collection: 'articles', seq: 0 });

		expect(snapshot.items).toEqual([
			{ id: '1', title: 'First post' },
			{ id: '2', title: 'Second post' },
		]);

		expect(await verifyPayload(snapshot as unknown as Record<string, unknown>, rootIssuer)).toBe(true);

		expect(flushedDelta).toEqual(bufferedDelta);
		expect(await verifyPayload(flushedDelta as unknown as Record<string, unknown>, rootIssuer)).toBe(true);

		expect(caughtUp).toEqual({ type: 'caught_up', collection: 'articles', seq: bufferedDelta.seq });

		conn.close(0n, []);
	});

	test('delta broadcast while flushed deltas are being written is delivered exactly once in seq order', async () => {
		const rootIssuer = rootKey.public().toString();
		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));
		const readAllDeferred = deferred<Record<string, unknown>[]>();
		const readAllStarted = deferred<void>();
		const writeGate = deferred<void>();
		const flushStarted = deferred<void>();

		provider.readAll = async () => {
			readAllStarted.resolve();
			return readAllDeferred.promise;
		};

		const originalSend = (
			server as unknown as { send: (session: unknown, message: unknown) => Promise<void> }
		).send.bind(server);

		let flushDeltaSeen = false;

		const sendSpy = vi.spyOn(
			server as unknown as { send: (session: unknown, message: unknown) => Promise<void> },
			'send',
		);

		sendSpy.mockImplementation(async (session, message) => {
			if (isDeltaMessage(message)) {
				if (flushDeltaSeen === false) {
					flushDeltaSeen = true;
					flushStarted.resolve();
				}

				await writeGate.promise;
			}

			return originalSend(session, message);
		});

		const conn = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream = await conn.openBi();

		await writeFrame(stream.send, { type: 'hello', version: 1 });
		await readFrame<P2PManifestMessage>(stream.recv);

		await writeFrame(stream.send, { type: 'sync', collection: 'articles', since_seq: 0 });
		await readAllStarted.promise;

		const bufferedDelta = await log.append({
			collection: 'articles',
			action: 'create',
			key: '3',
			item: { id: '3', title: 'Buffered during readAll' },
		});

		await server.broadcast(bufferedDelta);

		readAllDeferred.resolve([
			{ id: '1', title: 'First post' },
			{ id: '2', title: 'Second post' },
		]);

		await flushStarted.promise;

		const lateDelta = await log.append({
			collection: 'articles',
			action: 'create',
			key: '4',
			item: { id: '4', title: 'Broadcast during flush' },
		});

		server.broadcast(lateDelta);

		writeGate.resolve();

		const snapshot = await readFrame<P2PSnapshotMessage>(stream.recv);
		const flushedDelta = await readFrame<P2PDeltaMessage>(stream.recv);
		const liveDelta = await readFrame<P2PDeltaMessage>(stream.recv);
		const caughtUp = await readFrame<P2PCaughtUpMessage>(stream.recv);

		expect(snapshot.seq).toBe(0);
		expect(flushedDelta).toEqual(bufferedDelta);
		expect(liveDelta).toEqual(lateDelta);
		expect(await verifyPayload(flushedDelta as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(await verifyPayload(liveDelta as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(caughtUp).toEqual({ type: 'caught_up', collection: 'articles', seq: lateDelta.seq });

		// Reconnecting from the latest cursor must not replay either delta.
		const conn2 = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream2 = await conn2.openBi();

		await writeFrame(stream2.send, { type: 'hello', version: 1 });
		await readFrame<P2PManifestMessage>(stream2.recv);

		await writeFrame(stream2.send, { type: 'sync', collection: 'articles', since_seq: lateDelta.seq });
		const caughtUp2 = await readFrame<P2PCaughtUpMessage>(stream2.recv);
		expect(caughtUp2).toEqual({ type: 'caught_up', collection: 'articles', seq: lateDelta.seq });

		sendSpy.mockRestore();
		conn.close(0n, []);
		conn2.close(0n, []);
	});

	test('delta broadcast while readSince is in flight is delivered exactly once', async () => {
		const rootIssuer = rootKey.public().toString();
		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));
		const readSinceDeferred = deferred<void>();

		const missed1 = await log.append({
			collection: 'articles',
			action: 'update',
			key: '2',
			item: { id: '2', title: 'Updated before catch-up' },
		});

		const missed2 = await log.append({
			collection: 'articles',
			action: 'delete',
			key: '1',
			item: null,
		});

		const originalReadSince = log.readSince.bind(log);

		vi.spyOn(log, 'readSince').mockImplementation(async (collection, sinceSeq) => {
			const result = await originalReadSince(collection, sinceSeq);
			await readSinceDeferred.promise;
			return result;
		});

		const conn = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream = await conn.openBi();

		await writeFrame(stream.send, { type: 'hello', version: 1 });
		await readFrame<P2PManifestMessage>(stream.recv);

		await writeFrame(stream.send, { type: 'sync', collection: 'articles', since_seq: missed1.seq });

		const liveDelta = await log.append({
			collection: 'articles',
			action: 'create',
			key: '3',
			item: { id: '3', title: 'Live during catch-up' },
		});

		await server.broadcast(liveDelta);

		readSinceDeferred.resolve();

		const replay1 = await readFrame<P2PDeltaMessage>(stream.recv);
		const replay2 = await readFrame<P2PDeltaMessage>(stream.recv);
		const caughtUp = await readFrame<P2PCaughtUpMessage>(stream.recv);

		expect(replay1).toEqual(missed2);
		expect(replay2).toEqual(liveDelta);
		expect(await verifyPayload(replay1 as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(await verifyPayload(replay2 as unknown as Record<string, unknown>, rootIssuer)).toBe(true);
		expect(caughtUp).toEqual({ type: 'caught_up', collection: 'articles', seq: liveDelta.seq });

		// Reconnecting from the same cursor must not replay the buffered delta again.
		const conn2 = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream2 = await conn2.openBi();

		await writeFrame(stream2.send, { type: 'sync', collection: 'articles', since_seq: liveDelta.seq });
		const caughtUp2 = await readFrame<P2PCaughtUpMessage>(stream2.recv);
		expect(caughtUp2).toEqual({ type: 'caught_up', collection: 'articles', seq: liveDelta.seq });

		conn.close(0n, []);
		conn2.close(0n, []);
	});

	test('latestSeq is read before readAll for since_seq = 0', async () => {
		const readAllDeferred = deferred<Record<string, unknown>[]>();
		let latestSeqResolved = false;

		const originalLatestSeq = log.latestSeq.bind(log);

		log.latestSeq = async (collection) => {
			const result = await originalLatestSeq(collection);
			latestSeqResolved = true;
			return result;
		};

		provider.readAll = async () => {
			expect(latestSeqResolved).toBe(true);
			return readAllDeferred.promise;
		};

		const alpnBytes = Array.from(Buffer.from(DEFAULT_P2P_ALPN));
		const conn = await clientEndpoint.connect(serverAddr(), alpnBytes);
		const stream = await conn.openBi();

		await writeFrame(stream.send, { type: 'hello', version: 1 });
		await readFrame<P2PManifestMessage>(stream.recv);

		await writeFrame(stream.send, { type: 'sync', collection: 'articles', since_seq: 0 });

		readAllDeferred.resolve([
			{ id: '1', title: 'First post' },
			{ id: '2', title: 'Second post' },
		]);

		const snapshot = await readFrame<P2PSnapshotMessage>(stream.recv);
		expect(snapshot.type).toBe('snapshot');

		conn.close(0n, []);
	});
});
