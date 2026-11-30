import type { Connection, Endpoint, EndpointAddr, SendStream } from '@number0/iroh';
import { readFrame } from '../../p2p/lib/framing.js';
import type { PresenceHeartbeat, PresenceRoom } from '../types.js';
import { decodeHeartbeat, encodeHeartbeat } from './heartbeat.js';

const RECONNECT_MIN_DELAY = 250;
const RECONNECT_MAX_DELAY = 10_000;

/** QUIC application close codes */
const CLOSE_OK = 0n;
const CLOSE_REJECTED = 1n;

export interface PresenceMeshOptions {
	endpoint: Pick<Endpoint, 'id' | 'connect'>;
	/** PRESENCE_PEERS: the peers this node dials, and the only ones it accepts */
	peers: EndpointAddr[];
	alpn: string;
	interval: number;
	/** This node's local members per room, already limited to what peers may see */
	snapshot: () => Promise<PresenceRoom[]>;
	onHeartbeat: (peer: string, heartbeat: PresenceHeartbeat) => void;
	/** The peer's connection to us closed; whatever it reported is gone */
	onPeerGone: (peer: string) => void;
	onError?: (error: unknown) => void;
}

interface Link {
	connection: Connection;
	send: SendStream;
}

/**
 * The `directus/presence/0` transport. Each node dials every peer and sends its heartbeats on
 * that connection; heartbeats arrive on the connections peers dial to us. So a pair of nodes holds
 * two connections, one per direction, and neither side needs to know who dials.
 */
export class PresenceMesh {
	private options: PresenceMeshOptions;
	private alpn: number[];
	private allowed = new Map<string, EndpointAddr>();
	/** Outgoing connections we send heartbeats on, by peer id */
	private links = new Map<string, Link>();
	/** Incoming connections we read heartbeats from, by peer id */
	private incoming = new Map<string, Connection>();
	private beating = false;
	private stopped = false;

	constructor(options: PresenceMeshOptions) {
		this.options = options;
		this.alpn = Array.from(Buffer.from(options.alpn));

		const self = options.endpoint.id().toString();

		for (const addr of options.peers) {
			const id = addr.id().toString();
			if (id !== self) this.allowed.set(id, addr);
		}
	}

	/** Start dialing every peer */
	start(): void {
		for (const [peer, addr] of this.allowed) void this.dialLoop(peer, addr);
	}

	async stop(): Promise<void> {
		this.stopped = true;

		for (const { connection } of this.links.values()) closeQuietly(connection, CLOSE_OK, 'shutdown');
		for (const connection of this.incoming.values()) closeQuietly(connection, CLOSE_OK, 'shutdown');

		this.links.clear();
		this.incoming.clear();
	}

	/** Ids of the peers we are currently sending heartbeats to */
	connectedPeers(): string[] {
		return [...this.links.keys()];
	}

	/** Send one heartbeat to every connected peer. Skipped while the previous one is still writing */
	async beat(): Promise<void> {
		if (this.beating || this.links.size === 0) return;

		this.beating = true;

		try {
			const frame = encodeHeartbeat(await this.options.snapshot(), this.options.interval);

			await Promise.all(
				[...this.links.values()].map(async ({ connection, send }) => {
					try {
						await send.writeAll(frame);
					} catch (error) {
						this.report(error);
						// Ends the dial loop's wait on `closed()`, which redials
						closeQuietly(connection, CLOSE_OK, 'write failed');
					}
				}),
			);
		} catch (error) {
			this.report(error);
		} finally {
			this.beating = false;
		}
	}

	/** Router handler for incoming connections. Peers not in PRESENCE_PEERS are refused */
	async handleConnection(connection: Connection): Promise<void> {
		const peer = connection.remoteId().toString();

		if (this.stopped || this.allowed.has(peer) === false) {
			closeQuietly(connection, CLOSE_REJECTED, 'unauthorized');
			return;
		}

		// A peer that redialed replaces its old connection
		const previous = this.incoming.get(peer);
		this.incoming.set(peer, connection);
		if (previous) closeQuietly(previous, CLOSE_OK, 'replaced');

		try {
			const recv = await connection.acceptUni();

			while (this.stopped === false) {
				this.options.onHeartbeat(peer, decodeHeartbeat(await readFrame(recv)));
			}
		} catch (error) {
			this.report(error);
		} finally {
			if (this.incoming.get(peer) === connection) {
				this.incoming.delete(peer);
				this.options.onPeerGone(peer);
			}

			closeQuietly(connection, CLOSE_OK, 'closed');
		}
	}

	/** Keep one outgoing connection open to a peer, redialing with backoff */
	private async dialLoop(peer: string, addr: EndpointAddr): Promise<void> {
		let delay = RECONNECT_MIN_DELAY;

		while (this.stopped === false) {
			try {
				const connection = await this.options.endpoint.connect(addr, this.alpn);
				const link = { connection, send: await connection.openUni() };

				this.links.set(peer, link);
				delay = RECONNECT_MIN_DELAY;

				// Tell the peer about our rooms now rather than at the next tick
				void this.beat();

				await connection.closed();

				if (this.links.get(peer) === link) this.links.delete(peer);
			} catch (error) {
				this.report(error);
				delay = Math.min(delay * 2, RECONNECT_MAX_DELAY);
			}

			if (this.stopped === false) await new Promise((resolve) => setTimeout(resolve, delay));
		}
	}

	private report(error: unknown): void {
		if (this.stopped === false) this.options.onError?.(error);
	}
}

function closeQuietly(connection: Connection, code: bigint, reason: string): void {
	try {
		connection.close(code, Array.from(Buffer.from(reason)));
	} catch {
		// Already closed
	}
}
