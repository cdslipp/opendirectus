import type { BiStream, Connection, Endpoint, EndpointAddr, Incoming, RecvStream, SendStream } from '@number0/iroh';
import { compress, decompress, deserialize, isCompressed, serialize, stringToUint8Array } from '../../utils/index.js';
import type { BusConfigIroh } from '../types/config.js';
import { BusChannels } from './channels.js';

/** Length prefix on every frame, big-endian uint32 */
const FRAME_HEADER_BYTES = 4;

/**
 * Upper bound on a single frame. The bus legitimately carries large payloads (the full schema
 * object is published on `get-schema`), so this is generous — it exists to stop a malformed or
 * hostile length prefix from allocating unbounded memory, not to constrain real messages.
 */
const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/**
 * ALPN the bus negotiates with peers.
 *
 * @NOTE exported because whoever binds the `Endpoint` has to advertise this exact string — an
 * endpoint bound on a different ALPN never yields a connection, and the mesh silently never forms.
 */
export const DEFAULT_ALPN = 'directus/bus/0';

const RECONNECT_MIN_DELAY = 250;
const RECONNECT_MAX_DELAY = 10_000;

/** QUIC application close codes */
const CLOSE_OK = 0n;
const CLOSE_REJECTED = 1n;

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
	connection: Connection;
	send: SendStream;
	/** Promise chain that serializes writes — concurrent `publish` calls must not interleave frames */
	queue: Promise<void>;
	/** Resolves once this link is dropped (by read/write error, replacement, or `destroy()`) */
	dropped: Promise<void>;
	onDropped: () => void;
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
export class BusIroh extends BusChannels {
	private compression: boolean;
	private compressionMinSize: number;
	private alpn: number[];
	private acceptIncoming: boolean;
	private onError: (error: unknown) => void;

	/** Allowlisted peers, keyed by their base32 endpoint id */
	private peers: Map<string, EndpointAddr>;
	/** Live connections, keyed by peer endpoint id */
	private links: Map<string, PeerLink>;

	private stopped = false;

	/**
	 * Settles once the bus has an endpoint and has started connecting to its peers. Never rejects —
	 * a failure to obtain the endpoint is passed to `onError` and leaves the bus local-only.
	 */
	readonly ready: Promise<void>;

	constructor(config: Omit<BusConfigIroh, 'type'>) {
		super(config.namespace);

		this.compression = config.compression ?? true;
		this.compressionMinSize = config.compressionMinSize ?? 1000;
		this.alpn = Array.from(stringToUint8Array(config.alpn ?? DEFAULT_ALPN));
		this.acceptIncoming = config.acceptIncoming ?? true;
		this.onError = config.onError ?? (() => {});

		this.links = new Map();
		this.peers = new Map();

		this.ready = this.start(config.endpoint, config.peers);
	}

	/**
	 * Wait for the endpoint, then start accepting and dialing.
	 *
	 * @NOTE publishing before this finishes is fine and needs no queueing: messages reach local
	 * subscribers immediately, and there are no peer links yet to write to — exactly the state of a
	 * bus whose peers simply haven't connected. Fire-and-forget delivery doesn't promise more.
	 */
	private async start(endpointConfig: BusConfigIroh['endpoint'], peersConfig: BusConfigIroh['peers']): Promise<void> {
		let endpoint: Endpoint;
		let peers: EndpointAddr[];

		try {
			[endpoint, peers] = await Promise.all([endpointConfig, peersConfig]);
		} catch (error) {
			this.report(error);
			return;
		}

		// Destroyed while the endpoint was still binding
		if (this.stopped === true) return;

		const selfId = endpoint.id().toString();

		for (const addr of peers) {
			const id = addr.id().toString();
			// Tolerate the node's own address appearing in the peer list — a shared env var listing
			// every node in the cluster is the expected way to configure this
			if (id !== selfId) this.peers.set(id, addr);
		}

		if (this.acceptIncoming === true) {
			void this.acceptLoop(endpoint);
		}

		for (const [id, addr] of this.peers) {
			// Deterministic dialer: of any two peers, only the one with the lexicographically smaller
			// id dials. Both sides dialing would open two connections per pair and every message
			// would be delivered twice.
			if (selfId < id) void this.dialLoop(endpoint, id, addr);
		}
	}

	async publish<T = unknown>(channel: string, message: T): Promise<void> {
		const namespaced = this.channelKey(channel);

		// Deliver to this node's own subscribers first, matching BusRedis (where the publisher's
		// subscriber connection receives its own message) and BusLocal
		this.emit(namespaced, message);

		if (this.links.size === 0) return;

		let binaryArray = serialize({ c: namespaced, p: message });

		if (this.compression === true && binaryArray.byteLength >= this.compressionMinSize) {
			binaryArray = await compress(binaryArray);
		}

		if (binaryArray.byteLength > MAX_FRAME_BYTES) {
			// Peers would reject the frame and drop the connection — fail here, where the offending
			// channel and payload are still in hand
			throw new Error(`Bus message on '${channel}' is ${binaryArray.byteLength} bytes, over the frame limit`);
		}

		const frame = frameFor(binaryArray);

		await Promise.all([...this.links.entries()].map(([peerId, link]) => this.write(peerId, link, frame)));
	}

	/**
	 * Stop the accept/dial loops and close every peer connection.
	 *
	 * @NOTE the `Endpoint` itself is owned by the caller and is deliberately left open — the same
	 * endpoint may be shared with other protocols on different ALPNs.
	 */
	override async destroy(): Promise<void> {
		this.stopped = true;

		for (const link of this.links.values()) {
			link.onDropped();
			closeWith(link.connection, CLOSE_OK, 'shutdown');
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
	private async acceptLoop(endpoint: Endpoint): Promise<void> {
		while (this.stopped === false) {
			try {
				const incoming = await endpoint.acceptNext();

				// The endpoint has been closed
				if (incoming === null) return;

				// Deliberately not awaited: completing the handshake involves waiting on the remote to
				// open its stream, and one slow or stalled peer must not stop every other peer from
				// connecting
				void this.accept(incoming);
			} catch (error) {
				this.report(error);
				// Back off rather than spinning if the endpoint is failing every accept
				if (this.stopped === false) await sleep(RECONNECT_MIN_DELAY);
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
			this.report(error);
			return;
		}

		await this.handleConnection(connection);
	}

	/**
	 * Handle an already-established incoming QUIC connection routed to this bus's ALPN.
	 *
	 * Used both by the internal accept loop and by an external multi-ALPN router sharing one
	 * `Endpoint` across multiple protocols (e.g. `directus/bus/0` and `directus/p2p/0`).
	 */
	async handleConnection(connection: Connection): Promise<void> {
		await this.ready;

		if (this.stopped === true) {
			closeWith(connection, CLOSE_OK, 'shutdown');
			return;
		}

		try {
			const peerId = connection.remoteId().toString();

			if (this.peers.has(peerId) === false) {
				closeWith(connection, CLOSE_REJECTED, 'unauthorized');
				return;
			}

			// The remote dialed us, so it owns stream creation — see the deterministic dialer note
			const stream = await connection.acceptBi();

			const hello = await stream.recv.readExact(HANDSHAKE.length);

			if (HANDSHAKE.some((byte, index) => hello[index] !== byte)) {
				closeWith(connection, CLOSE_REJECTED, 'bad handshake');
				return;
			}

			this.register(peerId, connection, stream);
		} catch (error) {
			this.report(error);
		}
	}

	/** Keep one connection open to the given peer, redialing with backoff whenever it drops */
	private async dialLoop(endpoint: Endpoint, peerId: string, addr: EndpointAddr): Promise<void> {
		let delay = RECONNECT_MIN_DELAY;

		while (this.stopped === false) {
			try {
				const connection = await endpoint.connect(addr, this.alpn);
				const stream = await connection.openBi();

				// Establishes the stream on the wire so the peer's acceptBi() resolves
				await stream.send.writeAll(HANDSHAKE);

				const link = this.register(peerId, connection, stream);

				if (link === undefined) return;

				delay = RECONNECT_MIN_DELAY;

				// Park until the peer closes the connection, the read/write loop drops this link, or
				// the bus shuts down
				await Promise.race([connection.closed(), link.dropped]);

				this.drop(peerId, link);
			} catch (error) {
				this.report(error);
				delay = Math.min(delay * 2, RECONNECT_MAX_DELAY);
			}

			if (this.stopped === false) await sleep(delay);
		}
	}

	private register(peerId: string, connection: Connection, stream: BiStream): PeerLink | undefined {
		if (this.stopped === true) {
			closeWith(connection, CLOSE_OK, 'shutdown');
			return undefined;
		}

		// A connection may already exist if the peer redialed before we noticed the old one drop
		this.drop(peerId);

		let onDropped!: () => void;

		const dropped = new Promise<void>((resolve) => {
			onDropped = resolve;
		});

		const link: PeerLink = { connection, send: stream.send, queue: Promise.resolve(), dropped, onDropped };

		this.links.set(peerId, link);

		void this.readLoop(peerId, link, stream.recv);

		return link;
	}

	/** Pull length-prefixed frames off a peer's stream until it errors or the bus shuts down */
	private async readLoop(peerId: string, link: PeerLink, recv: RecvStream): Promise<void> {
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
			this.report(error);
			this.drop(peerId, link);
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

	private write(peerId: string, link: PeerLink, frame: number[]): Promise<void> {
		link.queue = link.queue.then(async () => {
			try {
				await link.send.writeAll(frame);
			} catch (error) {
				this.report(error);
				this.drop(peerId, link);
			}
		});

		return link.queue;
	}

	private drop(peerId: string, expected?: PeerLink): void {
		const link = this.links.get(peerId);

		if (link === undefined) return;

		// Ignore stale read/write errors from a connection that has already been replaced
		if (expected !== undefined && link !== expected) return;

		this.links.delete(peerId);
		link.onDropped();

		closeWith(link.connection, CLOSE_OK, 'closed');
	}

	/**
	 * Surface a transport error to the caller.
	 *
	 * Dropped connections and failed dials are expected during a shutdown, so they're suppressed
	 * once `destroy()` has run rather than reported as faults. So is a connection that ended
	 * deliberately — a peer restarting closes cleanly, and reporting that turns every routine
	 * deploy into a pair of stack traces per node.
	 */
	private report(error: unknown): void {
		if (this.stopped === false && isCleanClose(error) === false) this.onError(error);
	}
}

/**
 * Whether an error is just the far side of an intentional close: the peer closed with `CLOSE_OK`, or
 * this node closed the connection itself (`drop`, a replaced link).
 *
 * @NOTE the bindings surface every failure as a `GenericFailure` whose message is the Rust `Debug`
 * form of the error, so the message is the only thing to go on. The match is deliberately narrow — a
 * change in that format makes clean closes noisy again, never hides a real fault.
 */
const isCleanClose = (error: unknown): boolean => {
	const message = error instanceof Error ? error.message : String(error);

	return message.includes('LocallyClosed') || /ApplicationClose \{ error_code: 0,/.test(message);
};

/** Close a connection with a human-readable reason, tolerating one that has already gone away */
const closeWith = (connection: Connection, code: bigint, reason: string): void => {
	try {
		connection.close(code, Array.from(stringToUint8Array(reason)));
	} catch {
		// Already closed
	}
};

/** Prefix a payload with its big-endian uint32 length */
const frameFor = (payload: Uint8Array): number[] => {
	const frame = new Uint8Array(FRAME_HEADER_BYTES + payload.byteLength);

	new DataView(frame.buffer).setUint32(0, payload.byteLength);
	frame.set(payload, FRAME_HEADER_BYTES);

	return Array.from(frame);
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
