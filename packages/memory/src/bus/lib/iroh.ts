import type { BiStream, Connection, Endpoint, EndpointAddr, Incoming, RecvStream, SendStream } from '@number0/iroh';
import {
	compress,
	decompress,
	deserialize,
	isCompressed,
	serialize,
	stringToUint8Array,
	withNamespace,
} from '../../utils/index.js';
import type { Bus, MessageHandler } from '../types/class.js';
import type { BusConfigIroh } from '../types/config.js';

/** Length prefix on every frame, big-endian uint32 */
const FRAME_HEADER_BYTES = 4;

/**
 * Upper bound on a single frame. The bus legitimately carries large payloads (the full schema
 * object is published on `get-schema`), so this is generous — it exists to stop a malformed or
 * hostile length prefix from allocating unbounded memory, not to constrain real messages.
 */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

const DEFAULT_ALPN = 'directus/bus/0';
const RECONNECT_MIN_DELAY = 250;
const RECONNECT_MAX_DELAY = 10_000;

/**
 * Preamble the dialer writes on a freshly opened stream: magic `DB` plus a protocol version.
 *
 * @NOTE this is not optional politeness. QUIC creates a stream lazily — the peer's `acceptBi()`
 * does not resolve until the initiator actually sends something — so without a preamble the
 * accepting side would block forever and never register the connection.
 */
const HANDSHAKE = [0x44, 0x42, 0x00, 0x01];

/** An established connection to a single peer, plus the state needed to write to it in order */
interface PeerLink {
	id: string;
	connection: Connection;
	send: SendStream;
	/** Promise chain that serializes writes — concurrent `publish` calls must not interleave frames */
	queue: Promise<void>;
}

/**
 * Message bus over direct iroh QUIC connections.
 *
 * Every node holds one long-lived connection to each allowlisted peer and publishes by writing a
 * length-prefixed frame to each of them. There is no gossip protocol and no topic membership: the
 * iroh Node bindings don't ship gossip, and for the handful of trusted infrastructure nodes this is
 * designed for, a direct mesh is both simpler and easier to secure.
 *
 * Delivery semantics match `BusRedis`: fire-and-forget, no replay after a reconnect, and a
 * publisher observes its own message (provided it is subscribed to that channel).
 *
 * @NOTE Trust is enforced on `Connection.remoteId()`, the QUIC-authenticated public key of the
 * remote endpoint. A peer that isn't on the allowlist is disconnected immediately. This bus carries
 * server logs, collaborative editing operations and full schema payloads, so it must only ever be
 * joined by trusted infrastructure — never by a user-run device.
 */
export class BusIroh implements Bus {
	private endpoint: Endpoint;
	private namespace: string;
	private compression: boolean;
	private compressionMinSize: number;
	private alpn: number[];
	private onError: (error: unknown) => void;

	/** Allowlisted peers, keyed by their base32 endpoint id */
	private peers: Map<string, EndpointAddr>;
	/** Live connections, keyed by peer endpoint id */
	private links: Map<string, PeerLink>;
	private handlers: Record<string, Set<MessageHandler<any>>>;

	private selfId: string;
	private stopped = false;

	constructor(config: Omit<BusConfigIroh, 'type'>) {
		this.endpoint = config.endpoint;
		this.namespace = config.namespace;
		this.compression = config.compression ?? true;
		this.compressionMinSize = config.compressionMinSize ?? 1000;
		this.alpn = Array.from(stringToUint8Array(config.alpn ?? DEFAULT_ALPN));
		this.onError = config.onError ?? (() => {});

		this.handlers = {};
		this.links = new Map();
		this.peers = new Map();

		this.selfId = this.endpoint.id().toString();

		for (const addr of config.peers) {
			const id = addr.id().toString();
			// Tolerate the node's own address appearing in the peer list — a shared env var listing
			// every node in the cluster is the expected way to configure this
			if (id !== this.selfId) this.peers.set(id, addr);
		}

		void this.acceptLoop();

		for (const [id, addr] of this.peers) {
			// Deterministic dialer: of any two peers, only the one with the lexicographically smaller
			// id dials. Both sides dialing would open two connections per pair and every message
			// would be delivered twice.
			if (this.selfId < id) void this.dialLoop(id, addr);
		}
	}

	async publish<T = unknown>(channel: string, message: T): Promise<void> {
		const namespaced = withNamespace(channel, this.namespace);

		// Deliver to this node's own subscribers first, matching BusRedis (where the publisher's
		// subscriber connection receives its own message) and BusLocal
		this.emit(namespaced, message);

		let binaryArray = serialize({ c: namespaced, p: message });

		if (this.compression === true && binaryArray.byteLength >= this.compressionMinSize) {
			binaryArray = await compress(binaryArray);
		}

		const frame = frameFor(binaryArray);

		await Promise.all([...this.links.values()].map((link) => this.write(link, frame)));
	}

	async subscribe<T = unknown>(channel: string, callback: MessageHandler<T>): Promise<void> {
		const namespaced = withNamespace(channel, this.namespace);

		const set = this.handlers[namespaced] ?? new Set();

		set.add(callback);

		this.handlers[namespaced] = set;
	}

	async unsubscribe<T = unknown>(channel: string, callback: MessageHandler<T>): Promise<void> {
		const namespaced = withNamespace(channel, this.namespace);

		const set = this.handlers[namespaced];

		if (set === undefined) {
			return;
		}

		set.delete(callback);

		if (set.size === 0) {
			delete this.handlers[namespaced];
		}
	}

	/**
	 * Stop the accept/dial loops and close every peer connection.
	 *
	 * @NOTE the `Endpoint` itself is owned by the caller and is deliberately left open — the same
	 * endpoint may be shared with other protocols on different ALPNs.
	 */
	async destroy(): Promise<void> {
		this.stopped = true;

		for (const link of this.links.values()) {
			link.connection.close(0n, Array.from(stringToUint8Array('shutdown')));
		}

		this.links.clear();
		this.handlers = {};
	}

	/** Endpoint ids of the peers currently connected. Intended for health checks and tests. */
	connectedPeers(): string[] {
		return [...this.links.keys()];
	}

	/**
	 * Accept incoming connections from allowlisted peers for the lifetime of the bus.
	 *
	 * @NOTE the handshake has to complete before `remoteId()` is known, so an unauthorized peer gets
	 * as far as an established QUIC connection before being closed. It never reaches a stream.
	 */
	private async acceptLoop(): Promise<void> {
		while (this.stopped === false) {
			try {
				const incoming = await this.endpoint.acceptNext();

				// The endpoint has been closed
				if (incoming === null) return;

				// Deliberately not awaited: completing the handshake involves waiting on the remote to
				// open its stream, and one slow or stalled peer must not stop every other peer from
				// connecting
				void this.accept(incoming);
			} catch (error) {
				if (this.stopped === false) {
					this.onError(error);
					// Back off rather than spinning if the endpoint is failing every accept
					await sleep(RECONNECT_MIN_DELAY);
				}
			}
		}
	}

	/** Complete the handshake for a single incoming connection and register it if it checks out */
	private async accept(incoming: Incoming): Promise<void> {
		let connection: Connection;

		try {
			const accepting = await incoming.accept();
			connection = await accepting.connect();
		} catch (error) {
			if (this.stopped === false) this.onError(error);
			return;
		}

		try {
			const peerId = connection.remoteId().toString();

			if (this.peers.has(peerId) === false) {
				connection.close(1n, Array.from(stringToUint8Array('unauthorized')));
				return;
			}

			// The remote dialed us, so it owns stream creation — see the deterministic dialer note
			const stream = await connection.acceptBi();

			const hello = await stream.recv.readExact(HANDSHAKE.length);

			if (HANDSHAKE.some((byte, index) => hello[index] !== byte)) {
				connection.close(1n, Array.from(stringToUint8Array('bad handshake')));
				return;
			}

			this.register(peerId, connection, stream);
		} catch (error) {
			if (this.stopped === false) this.onError(error);
		}
	}

	/** Keep one connection open to the given peer, redialing with backoff whenever it drops */
	private async dialLoop(peerId: string, addr: EndpointAddr): Promise<void> {
		let delay = RECONNECT_MIN_DELAY;

		while (this.stopped === false) {
			if (this.links.has(peerId) === false) {
				try {
					const connection = await this.endpoint.connect(addr, this.alpn);
					const stream = await connection.openBi();

					// Establishes the stream on the wire so the peer's acceptBi() resolves
					await stream.send.writeAll(HANDSHAKE);

					this.register(peerId, connection, stream);
					delay = RECONNECT_MIN_DELAY;
				} catch (error) {
					if (this.stopped === false) this.onError(error);
					delay = Math.min(delay * 2, RECONNECT_MAX_DELAY);
				}
			}

			await sleep(delay);
		}
	}

	private register(peerId: string, connection: Connection, stream: BiStream): void {
		if (this.stopped === true) {
			connection.close(0n, Array.from(stringToUint8Array('shutdown')));
			return;
		}

		// A connection may already exist if the peer redialed before we noticed the old one drop
		this.drop(peerId);

		this.links.set(peerId, { id: peerId, connection, send: stream.send, queue: Promise.resolve() });

		void this.readLoop(peerId, stream.recv);
	}

	/** Pull length-prefixed frames off a peer's stream until it errors or the bus shuts down */
	private async readLoop(peerId: string, recv: RecvStream): Promise<void> {
		try {
			while (this.stopped === false) {
				const header = Uint8Array.from(await recv.readExact(FRAME_HEADER_BYTES));
				const length = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(0);

				if (length === 0 || length > MAX_FRAME_BYTES) {
					throw new Error(`Invalid frame length ${length} from peer ${peerId}`);
				}

				await this.dispatch(Uint8Array.from(await recv.readExact(length)));
			}
		} catch (error) {
			if (this.stopped === false) {
				this.onError(error);
				this.drop(peerId);
			}
		}
	}

	private async dispatch(binaryArray: Uint8Array): Promise<void> {
		let bytes = binaryArray;

		if (this.compression === true && isCompressed(bytes)) {
			bytes = await decompress(bytes);
		}

		const frame = deserialize<{ c: string; p: unknown }>(bytes);

		if (frame === undefined) return;

		this.emit(frame.c, frame.p);
	}

	/**
	 * @NOTE this method expects the namespaced channel name
	 *
	 * Handler errors are swallowed, consistent with BusLocal — and doubly important here, where a
	 * throwing handler would otherwise tear down the peer's read loop.
	 */
	private emit(namespaced: string, payload: unknown): void {
		this.handlers[namespaced]?.forEach((callback) => {
			try {
				callback(payload);
			} catch {
				// Do nothing..
			}
		});
	}

	private write(link: PeerLink, frame: number[]): Promise<void> {
		link.queue = link.queue.then(async () => {
			try {
				await link.send.writeAll(frame);
			} catch (error) {
				if (this.stopped === false) {
					this.onError(error);
					this.drop(link.id);
				}
			}
		});

		return link.queue;
	}

	private drop(peerId: string): void {
		const link = this.links.get(peerId);

		if (link === undefined) return;

		this.links.delete(peerId);

		try {
			link.connection.close(0n, Array.from(stringToUint8Array('closed')));
		} catch {
			// Already gone
		}
	}
}

/** Prefix a payload with its big-endian uint32 length */
const frameFor = (payload: Uint8Array): number[] => {
	const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);

	new DataView(frame.buffer).setUint32(0, payload.byteLength);
	frame.set(payload, FRAME_HEADER_BYTES);

	return Array.from(frame);
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
