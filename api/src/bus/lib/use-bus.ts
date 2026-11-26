import { useEnv } from '@directus/env';
import { type Bus, type BusIroh, createBus, DEFAULT_ALPN } from '@directus/memory';
import { irohConfigAvailable, irohReady } from '../../iroh/index.js';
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
		// Handed over as promises: this runs at module scope during the import graph, and binding is
		// async. The bus delivers locally straight away and joins the mesh once the bind lands
		const iroh = irohReady();
		const alpn = (env['IROH_ALPN'] as string) ?? DEFAULT_ALPN;

		const bus = createBus({
			type: 'iroh',
			endpoint: iroh.then((state) => state.endpoint),
			peers: iroh.then((state) => state.peers),
			namespace: (env['IROH_BUS_NAMESPACE'] as string) ?? 'directus:bus',
			// Resolved here rather than left to the bus default, because the endpoint was bound on this
			// same value. The two must agree exactly or no connection is ever accepted
			alpn,
			// The shared IrohRouter owns `endpoint.acceptNext()` so other ALPNs (e.g. `directus/p2p/0`)
			// can coexist on the same endpoint
			acceptIncoming: false,
			// Failed dials and dropped connections are routine — a peer restarting produces several —
			// so they're logged rather than thrown. Without this they'd be swallowed entirely, leaving
			// nothing to debug a mesh that won't form
			//
			// @NOTE the logger is resolved when an error fires, never while building the bus.
			// `useLogger()` constructs a `LogsStream`, which calls `useBus()` — looking it up here
			// would recurse until the stack blew
			onError: (error) => useLogger().warn(error, 'Iroh bus transport error'),
		});

		void iroh
			.then((state) => {
				state.router?.register(alpn, (connection) => (bus as BusIroh).handleConnection(connection));
			})
			.catch(() => {
				// Bind failures are already reported through BusIroh's `onError`
			});

		_cache.bus = bus;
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
