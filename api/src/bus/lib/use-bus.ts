import { useEnv } from '@directus/env';
import { type Bus, createBus, DEFAULT_ALPN } from '@directus/memory';
import { irohConfigAvailable, useEndpoint, usePeers } from '../../iroh/index.js';
import { useLogger } from '../../logger/index.js';
import { redisConfigAvailable, useRedis } from '../../redis/index.js';

export const _cache: { bus: Bus | undefined } = {
	bus: undefined,
};

/**
 * Returns globally shared message bus. If Redis is available, will use a redis-driven pub/sub bus.
 * If iroh is configured instead, will use a direct QUIC mesh between the allowlisted peers.
 * Otherwise will default to a local-only bus.
 *
 * @NOTE Redis takes precedence when both are configured, rather than erroring — swapping transports
 * is then a matter of removing the Redis configuration, and a half-migrated deployment keeps working.
 */
export const useBus = () => {
	if (_cache.bus) {
		return _cache.bus;
	}

	const env = useEnv();

	if (redisConfigAvailable()) {
		_cache.bus = createBus({
			type: 'redis',
			redis: useRedis(),
			namespace: (env['REDIS_BUS_NAMESPACE'] as string) ?? 'directus:bus',
		});
	} else if (irohConfigAvailable()) {
		_cache.bus = createBus({
			type: 'iroh',
			endpoint: useEndpoint(),
			peers: usePeers(),
			namespace: (env['IROH_BUS_NAMESPACE'] as string) ?? 'directus:bus',
			// Resolved here rather than left to the bus default, because the endpoint was bound on this
			// same value. The two must agree exactly or no connection is ever accepted
			alpn: (env['IROH_ALPN'] as string) ?? DEFAULT_ALPN,
			// Failed dials and dropped connections are routine — a peer restarting produces several —
			// so they're logged rather than thrown. Without this they'd be swallowed entirely, leaving
			// nothing to debug a mesh that won't form
			//
			// @NOTE the logger is resolved when an error fires, never while building the bus.
			// `useLogger()` constructs a `LogsStream`, which calls `useBus()` — looking it up here
			// would recurse until the stack blew
			onError: (error) => useLogger().warn(error, 'Iroh bus transport error'),
		});
	} else {
		_cache.bus = createBus({ type: 'local' });
	}

	return _cache.bus;
};

/**
 * Tear down the shared bus, releasing its handlers and any connection it opened itself.
 */
export const destroyBus = async (): Promise<void> => {
	const bus = _cache.bus;

	_cache.bus = undefined;

	await bus?.destroy();
};
