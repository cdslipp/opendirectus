import { useEnv } from '@directus/env';
import { type CacheConfig, defineCache } from '@directus/memory';
import { useBus } from '../bus/index.js';
import { irohConfigAvailable } from '../iroh/index.js';
import { redisConfigAvailable, useRedis } from '../redis/index.js';
import { getMilliseconds } from '../utils/get-milliseconds.js';

const env = useEnv();
const ttl = getMilliseconds(env['CACHE_SYSTEM_TTL']);

const getConfig = (): CacheConfig => {
	if (redisConfigAvailable()) {
		return {
			type: 'multi',
			redis: {
				namespace: (env['REDIS_PERMISSIONS_NAMESPACE'] as string) ?? 'permissions',
				redis: useRedis(),
				...(ttl !== undefined ? { ttl } : {}),
			},
			local: {
				maxKeys: 100,
			},
		};
	}

	// No shared store under iroh, but permissions are derived from the database, so every node can
	// recompute its own. What must reach the other nodes is that an entry went stale — otherwise they
	// keep serving revoked or outdated permissions until the entry is evicted
	if (irohConfigAvailable()) {
		return {
			type: 'local-bus',
			local: {
				maxKeys: 500,
			},
			bus: useBus(),
			channel: 'permissions-cache',
		};
	}

	return {
		type: 'local',
		maxKeys: 500,
	};
};

export const useCache = defineCache(getConfig());

export function clearCache() {
	const cache = useCache();
	return cache.clear();
}

/**
 * Clear only this node's local permission cache without broadcasting to peers.
 *
 * Used by the `schemaChanged` bus subscriber: the originating node already broadcast a cluster-wide
 * clear, so each receiving node only needs to drop its own local entries after evicting the old
 * schema — avoiding an N-node broadcast storm.
 */
export function clearLocalCache() {
	const cache = useCache();

	if ('clearLocal' in cache && typeof cache.clearLocal === 'function') {
		return (cache as { clearLocal: () => Promise<void> }).clearLocal();
	}

	if ('local' in cache && cache.local && typeof (cache.local as { clear?: unknown }).clear === 'function') {
		return (cache.local as { clear: () => Promise<void> }).clear();
	}

	return cache.clear();
}
