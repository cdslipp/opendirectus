import type { Redis } from 'ioredis';
import type { Bus } from '../../bus/types/class.js';

export interface CacheConfigAbstract {
	/**
	 * Where the data is stored
	 *
	 * `local` - Local memory
	 * `redis` - Redis instance
	 * `multi` - Multi-stage cache. In-memory as L1, Redis as L2
	 * `local-bus` - In-memory on every node, with invalidations propagated over a message bus
	 */
	type: 'local' | 'redis' | 'multi' | 'local-bus';
}

export interface CacheConfigLocal extends CacheConfigAbstract {
	type: 'local';

	/**
	 * Maximum number of keys to store in the cache
	 */
	maxKeys?: number;
}

export interface CacheConfigRedis extends CacheConfigAbstract {
	type: 'redis';

	/**
	 * Used to prefix the keys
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
	 * Time-to-Live expires keys after duration in milliseconds.
	 */
	ttl?: number;

	/**
	 * Existing or new Redis connection to use with this memory class
	 */
	redis: Redis;
}

export interface CacheConfigMulti extends CacheConfigAbstract {
	type: 'multi';

	/**
	 * Configuration for the L1 cache
	 */
	local: Omit<CacheConfigLocal, 'type'>;

	/**
	 * Configuration for the L2 cache
	 */
	redis: Omit<CacheConfigRedis, 'type'>;
}

export interface CacheConfigLocalBus extends CacheConfigAbstract {
	type: 'local-bus';

	/**
	 * Configuration for the per-node in-memory store
	 */
	local: Omit<CacheConfigLocal, 'type'>;

	/**
	 * Bus that carries invalidations between nodes. Owned by the caller — the cache never destroys it,
	 * so it can be the process-wide shared bus
	 */
	bus: Bus;

	/**
	 * Bus channel the invalidations travel on. Must be unique per cache sharing the same bus
	 */
	channel: string;
}

export type CacheConfig = CacheConfigLocal | CacheConfigRedis | CacheConfigMulti | CacheConfigLocalBus;
