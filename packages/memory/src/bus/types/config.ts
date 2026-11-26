import type { Endpoint, EndpointAddr } from '@number0/iroh';
import type { Redis } from 'ioredis';

export interface BusConfigAbstract {
	/**
	 * Where the messages are sent through
	 *
	 * `local` - Local memory. Only intended for single-process instances.
	 * `redis` - Redis instance
	 * `iroh` - Direct QUIC connections to allowlisted peer nodes. No central broker.
	 */
	type: 'local' | 'redis' | 'iroh';
}

export interface BusConfigLocal extends BusConfigAbstract {
	type: 'local';
}

export interface BusConfigRedis extends BusConfigAbstract {
	type: 'redis';

	/**
	 * Used to prefix the keys in Redis
	 */
	namespace: string;

	/**
	 * Enable Gzip compression
	 *
	 * @default true
	 */
	compression?: boolean;

	/**
	 * Minimum byte size of the value before compression is enabled.
	 *
	 * There's a trade-off in size versus time spent compressing values with Gzip. For values lower
	 * than ~1k in byte size, the juice isn't worth the squeeze
	 *
	 * @default 1000
	 */
	compressionMinSize?: number;

	/**
	 * Existing or new Redis connection to use with this memory class
	 */
	redis: Redis;
}

export interface BusConfigIroh extends BusConfigAbstract {
	type: 'iroh';

	/**
	 * Bound iroh endpoint used to reach peers. Its lifecycle is owned by the caller — the bus never
	 * closes it, so the same endpoint can be shared with other protocols on different ALPNs.
	 *
	 * May be a promise for an endpoint that is still binding. The bus is usable immediately — it
	 * delivers to local subscribers and starts connecting once the endpoint resolves.
	 */
	endpoint: Endpoint | Promise<Endpoint>;

	/**
	 * Addresses of the peer nodes allowed on this bus. This doubles as the ACL: connections from an
	 * endpoint id that isn't listed here are closed immediately.
	 *
	 * The node's own address may be included and is ignored, so every node in a cluster can be
	 * configured with the same list.
	 *
	 * @NOTE the bus carries server logs, collaborative editing operations and full schema payloads.
	 * Only trusted infrastructure nodes belong here — never a user-run device.
	 *
	 * May be a promise, resolved alongside `endpoint`.
	 */
	peers: EndpointAddr[] | Promise<EndpointAddr[]>;

	/**
	 * Used to prefix the channel names
	 */
	namespace: string;

	/**
	 * Enable Gzip compression
	 *
	 * @default true
	 */
	compression?: boolean;

	/**
	 * Minimum byte size of the value before compression is enabled.
	 *
	 * There's a trade-off in size versus time spent compressing values with Gzip. For values lower
	 * than ~1k in byte size, the juice isn't worth the squeeze
	 *
	 * @default 1000
	 */
	compressionMinSize?: number;

	/**
	 * ALPN protocol identifier negotiated with peers. Only endpoints agreeing on this string can
	 * establish a bus connection.
	 *
	 * @default 'directus/bus/0'
	 */
	alpn?: string;

	/**
	 * Whether this bus should run its own `endpoint.acceptNext()` loop.
	 *
	 * Set to `false` when an external ALPN router owns `acceptNext()` on a shared endpoint and
	 * forwards bus connections to {@link BusIroh.handleConnection}.
	 *
	 * @default true
	 */
	acceptIncoming?: boolean;

	/**
	 * Called for transport-level errors (failed dials, dropped connections, malformed frames).
	 *
	 * These are expected during normal operation — a peer restarting produces several — so they are
	 * reported rather than thrown. Defaults to ignoring them.
	 */
	onError?: (error: unknown) => void;
}

export type BusConfig = BusConfigLocal | BusConfigRedis | BusConfigIroh;
