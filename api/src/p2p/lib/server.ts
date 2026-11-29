import type { LocalSchema } from '@directus/local-first';
import type { Connection, SecretKey, SendStream } from '@number0/iroh';
import type { SyncLog, SyncLogEntry } from '../../local-first/log.js';
import {
	P2P_PROTOCOL_VERSION,
	type P2PClientMessage,
	type P2PCollectionMeta,
	type P2PDeltaMessage,
	type P2PManifestMessage,
	type P2PSnapshotMessage,
} from '../types.js';
import { readFrame, writeFrame } from './framing.js';
import { signPayload } from './sign.js';

export interface P2PExport {
	/** The p2p target's local schema, restricted to the exported collections. */
	schema: LocalSchema;
	/** `hashSchema(schema)` */
	hash: string;
	/** Exported collections: `P2P_PUBLIC_COLLECTIONS ∩ collections in the target`. */
	collections: string[];
}

export interface P2PCollectionProvider {
	/** The current projection. Called on every `hello` and `sync`, so it follows schema changes. */
	getExport(): Promise<P2PExport>;
	/** Return all current rows in the collection, projected fields only, for an initial snapshot. */
	readAll(collection: string): Promise<Record<string, unknown>[]>;
	/** Return one row's projected fields, or `null` when it's gone or unreadable. */
	readOne(collection: string, key: string): Promise<Record<string, unknown> | null>;
}

interface PeerSession {
	peerId: string;
	connection: Connection;
	send: SendStream;
	subscriptions: Set<string>;
	/** Buffered deltas per collection while catching up; `null` means live (no buffering). */
	buffers: Map<string, P2PDeltaMessage[] | null>;
	/** Highest delta seq actually queued to `send` for each collection. */
	lastSeq: Map<string, number>;
	queue: Promise<void>;
}

const CLOSE_OK = 0n;

/** Log entries read per query during cursor catch-up. */
const CATCH_UP_PAGE = 500;

/**
 * Serves the `directus/p2p/0` replication protocol to community nodes over iroh QUIC.
 *
 * Only the collections the provider exports (never `directus_*` system tables) are exposed.
 * Every manifest, snapshot, and delta is signed by `secretKey`.
 */
export class P2PServer {
	private log: SyncLog;
	private provider: P2PCollectionProvider;
	private secretKey: SecretKey;
	private onError: (error: unknown) => void;
	private sessions = new Set<PeerSession>();
	private stopped = false;
	private broadcasts: Promise<void> = Promise.resolve();

	constructor(options: {
		log: SyncLog;
		provider: P2PCollectionProvider;
		secretKey: SecretKey;
		onError?: (error: unknown) => void;
	}) {
		this.log = options.log;
		this.provider = options.provider;
		this.secretKey = options.secretKey;
		this.onError = options.onError ?? (() => {});
	}

	/** Number of currently connected community node sessions. */
	connectedCount(): number {
		return this.sessions.size;
	}

	/** Handle an incoming QUIC connection routed to `directus/p2p/0`. */
	async handleConnection(connection: Connection): Promise<void> {
		if (this.stopped === true) {
			closeQuietly(connection, 'shutdown');
			return;
		}

		let session: PeerSession | undefined;

		try {
			const stream = await connection.acceptBi();
			const peerId = connection.remoteId().toString();

			session = {
				peerId,
				connection,
				send: stream.send,
				subscriptions: new Set(),
				buffers: new Map(),
				lastSeq: new Map(),
				queue: Promise.resolve(),
			};

			this.sessions.add(session);

			while (this.stopped === false) {
				const message = await readFrame<P2PClientMessage>(stream.recv);
				await this.handleMessage(session, message);
			}
		} catch (error) {
			if (this.stopped === false) this.onError(error);
		} finally {
			if (session !== undefined) {
				this.sessions.delete(session);
				closeQuietly(session.connection, 'closed');
			}
		}
	}

	/**
	 * Push a newly logged change, as a signed delta, to every session subscribed to its collection.
	 * Broadcasts run one at a time, so a delta read later (fresher) is never sent before an older one.
	 */
	broadcast(entry: SyncLogEntry): Promise<void> {
		this.broadcasts = this.broadcasts.then(() => this.broadcastNow(entry)).catch((error) => this.onError(error));
		return this.broadcasts;
	}

	private async broadcastNow(entry: SyncLogEntry): Promise<void> {
		const subscribed = (session: PeerSession) => session.subscriptions.has(entry.collection);
		if ([...this.sessions].some(subscribed) === false) return;

		const delta = await this.buildDelta(entry);
		const targets = [...this.sessions].filter(subscribed);

		await Promise.all(
			targets.map((session) => {
				const buffer = session.buffers.get(delta.collection);

				if (Array.isArray(buffer)) {
					buffer.push(delta);
					return Promise.resolve();
				}

				return this.send(session, delta);
			}),
		);
	}

	/** Close all connected community node sessions. */
	async destroy(): Promise<void> {
		this.stopped = true;

		for (const session of this.sessions) {
			closeQuietly(session.connection, 'shutdown');
		}

		this.sessions.clear();
	}

	private async handleMessage(session: PeerSession, message: P2PClientMessage): Promise<void> {
		if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
			await this.send(session, { type: 'error', code: 'BAD_MESSAGE', message: 'Malformed protocol message' });
			return;
		}

		if (message.type === 'hello') {
			const exported = await this.provider.getExport();
			const collections: P2PCollectionMeta[] = [];

			for (const collection of exported.schema.collections) {
				if (isExported(exported, collection.collection) === false) continue;

				collections.push({
					name: collection.collection,
					primary_key: collection.primary,
					latest_seq: await this.log.head([collection.collection]),
				});
			}

			const unsigned = {
				type: 'manifest' as const,
				version: P2P_PROTOCOL_VERSION,
				generated_at: new Date().toISOString(),
				schema: exported.schema,
				schema_hash: exported.hash,
				collections,
			};

			const manifest: P2PManifestMessage = {
				...unsigned,
				auth: signPayload(this.secretKey, unsigned),
			};

			await this.send(session, manifest);
			return;
		}

		if (message.type === 'sync') {
			const { collection } = message;
			const sinceSeq = typeof message.since_seq === 'number' && message.since_seq > 0 ? message.since_seq : 0;

			if (isExported(await this.provider.getExport(), collection) === false) {
				await this.send(session, {
					type: 'error',
					code: 'UNKNOWN_COLLECTION',
					message: `Collection "${collection}" is not replicated over P2P`,
				});

				return;
			}

			// Subscribe and start buffering live deltas for this collection before reading the
			// log or collection state. This closes the race where a delta is broadcast while
			// the snapshot / catch-up window is in flight.
			session.subscriptions.add(collection);
			session.buffers.set(collection, []);

			if (sinceSeq === 0) {
				const seq = await this.log.head([collection]);
				const items = await this.provider.readAll(collection);

				const unsigned = {
					type: 'snapshot' as const,
					collection,
					seq,
					items,
				};

				const snapshot: P2PSnapshotMessage = {
					...unsigned,
					auth: signPayload(this.secretKey, unsigned),
				};

				await this.send(session, snapshot);
				const flushedSeq = await this.flushBuffer(session, collection, seq);
				const caughtUpSeq = Math.max(flushedSeq, session.lastSeq.get(collection) ?? 0);
				await this.send(session, { type: 'caught_up', collection, seq: caughtUpSeq });
				return;
			}

			// Current state per key changed since the cursor, one delta each (state, not history)
			let lastSeq = sinceSeq;
			let more = true;

			while (more) {
				const page = await this.log.changesSince(lastSeq, [collection], CATCH_UP_PAGE);
				more = page.more;

				for (const entry of page.entries) {
					await this.send(session, await this.buildDelta(entry));
					lastSeq = entry.seq;
				}
			}

			const flushedSeq = await this.flushBuffer(session, collection, lastSeq);
			const caughtUpSeq = Math.max(flushedSeq, session.lastSeq.get(collection) ?? 0);
			await this.send(session, { type: 'caught_up', collection, seq: caughtUpSeq });
			return;
		}

		await this.send(session, {
			type: 'error',
			code: 'UNKNOWN_TYPE',
			message: `Unsupported message type "${(message as { type: string }).type}"`,
		});
	}

	/** Read the item as it is now and sign the delta. A deleted or unreadable item is a delete. */
	private async buildDelta(entry: SyncLogEntry): Promise<P2PDeltaMessage> {
		const item = entry.action === 'upsert' ? await this.provider.readOne(entry.collection, entry.key) : null;

		const unsigned = {
			type: 'delta' as const,
			seq: entry.seq,
			collection: entry.collection,
			action: item === null ? ('delete' as const) : ('upsert' as const),
			key: entry.key,
			item,
			timestamp: entry.timestamp,
		};

		return { ...unsigned, auth: signPayload(this.secretKey, unsigned) };
	}

	private flushBuffer(session: PeerSession, collection: string, afterSeq: number): Promise<number> {
		const buffer = session.buffers.get(collection);

		if (!Array.isArray(buffer)) {
			return Promise.resolve(afterSeq);
		}

		const toSend = buffer.filter((delta) => delta.seq > afterSeq).sort((a, b) => a.seq - b.seq);

		// Go live synchronously before queueing the sends. Any delta broadcast after this
		// point is sent directly and is queued after the flushed deltas by session.queue.
		session.buffers.set(collection, null);
		buffer.length = 0;

		if (toSend.length === 0) {
			return Promise.resolve(afterSeq);
		}

		return Promise.all(toSend.map((delta) => this.send(session, delta))).then(() => toSend[toSend.length - 1]!.seq);
	}

	private send(session: PeerSession, message: unknown): Promise<void> {
		if (isDeltaMessage(message)) {
			session.lastSeq.set(message.collection, message.seq);
		}

		session.queue = session.queue.then(async () => {
			try {
				await writeFrame(session.send, message);
			} catch (error) {
				this.sessions.delete(session);
				closeQuietly(session.connection, 'write error');
				if (this.stopped === false) this.onError(error);
			}
		});

		return session.queue;
	}
}

/** Never expose Directus system tables over P2P, even if misconfigured. */
function isExported(exported: P2PExport, collection: string): boolean {
	return exported.collections.includes(collection) && collection.startsWith('directus_') === false;
}

function isDeltaMessage(message: unknown): message is P2PDeltaMessage {
	return typeof message === 'object' && message !== null && (message as { type?: string }).type === 'delta';
}

function closeQuietly(connection: Connection, reason: string): void {
	try {
		connection.close(CLOSE_OK, Array.from(Buffer.from(reason, 'utf8')));
	} catch {
		// Already closed
	}
}
