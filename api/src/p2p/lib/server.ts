import type { Connection, SecretKey, SendStream } from '@number0/iroh';
import {
	P2P_PROTOCOL_VERSION,
	type P2PClientMessage,
	type P2PCollectionMeta,
	type P2PDeltaMessage,
	type P2PManifestMessage,
	type P2PSnapshotMessage,
} from '../types.js';
import { readFrame, writeFrame } from './framing.js';
import type { P2PLogStore } from './log.js';
import { signPayload } from './sign.js';

export interface P2PCollectionProvider {
	/** Primary key column name for the collection (default `'id'`). */
	getPrimaryKey(collection: string): Promise<string>;
	/** Return all current public rows in the collection for an initial snapshot. */
	readAll(collection: string): Promise<Record<string, unknown>[]>;
}

interface PeerSession {
	peerId: string;
	connection: Connection;
	send: SendStream;
	subscriptions: Set<string>;
	queue: Promise<void>;
}

const CLOSE_OK = 0n;

/**
 * Serves the `directus/p2p/0` replication protocol to community nodes over iroh QUIC.
 *
 * Only collections explicitly listed in `collections` (never `directus_*` system tables) are
 * exposed. Every manifest, snapshot, and delta is signed by `secretKey`.
 */
export class P2PServer {
	private collections: Set<string>;
	private log: P2PLogStore;
	private provider: P2PCollectionProvider;
	private secretKey: SecretKey;
	private onError: (error: unknown) => void;
	private sessions = new Set<PeerSession>();
	private stopped = false;

	constructor(options: {
		collections: string[];
		log: P2PLogStore;
		provider: P2PCollectionProvider;
		secretKey: SecretKey;
		onError?: (error: unknown) => void;
	}) {
		// Never expose Directus system tables over P2P, even if misconfigured
		this.collections = new Set(
			options.collections.map((c) => c.trim()).filter((c) => c.length > 0 && c.startsWith('directus_') === false),
		);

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

	/** Broadcast a newly appended signed delta to every session subscribed to its collection. */
	async broadcast(delta: P2PDeltaMessage): Promise<void> {
		const targets = [...this.sessions].filter((session) => session.subscriptions.has(delta.collection));
		await Promise.all(targets.map((session) => this.send(session, delta)));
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
			const collections: P2PCollectionMeta[] = [];

			for (const name of this.collections) {
				const [primary_key, latest_seq] = await Promise.all([
					this.provider.getPrimaryKey(name),
					this.log.latestSeq(name),
				]);

				collections.push({ name, primary_key, latest_seq });
			}

			const unsigned = {
				type: 'manifest' as const,
				version: P2P_PROTOCOL_VERSION,
				generated_at: new Date().toISOString(),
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

			if (this.collections.has(collection) === false) {
				await this.send(session, {
					type: 'error',
					code: 'UNKNOWN_COLLECTION',
					message: `Collection "${collection}" is not replicated over P2P`,
				});

				return;
			}

			if (sinceSeq === 0) {
				const [seq, items] = await Promise.all([this.log.latestSeq(collection), this.provider.readAll(collection)]);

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
				session.subscriptions.add(collection);
				await this.send(session, { type: 'caught_up', collection, seq });
				return;
			}

			const deltas = await this.log.readSince(collection, sinceSeq);
			let lastSeq = sinceSeq;

			for (const delta of deltas) {
				await this.send(session, delta);
				lastSeq = delta.seq;
			}

			session.subscriptions.add(collection);
			await this.send(session, { type: 'caught_up', collection, seq: lastSeq });
			return;
		}

		await this.send(session, {
			type: 'error',
			code: 'UNKNOWN_TYPE',
			message: `Unsupported message type "${(message as { type: string }).type}"`,
		});
	}

	private send(session: PeerSession, message: unknown): Promise<void> {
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

function closeQuietly(connection: Connection, reason: string): void {
	try {
		connection.close(CLOSE_OK, Array.from(Buffer.from(reason, 'utf8')));
	} catch {
		// Already closed
	}
}
