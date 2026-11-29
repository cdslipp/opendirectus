import { useEnv } from '@directus/env';
import { type BusLocal, type BusRedis, createBus, DEFAULT_ALPN } from '@directus/memory';
import type { EndpointAddr, Endpoint as IrohEndpoint } from '@number0/iroh';
import type { Redis } from 'ioredis';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { irohConfigAvailable, irohReady } from '../../iroh/index.js';
import { IrohRouter } from '../../iroh/lib/router.js';
import { redisConfigAvailable, useRedis } from '../../redis/index.js';
import { _cache, destroyBus, useBus } from './use-bus.js';

vi.mock('@directus/env');
vi.mock('../../iroh/index.js');
vi.mock('../../redis/index.js');
vi.mock('@directus/memory');

// Hoisted so the mock factory, which vitest lifts above the imports, can close over them
const { useLogger, warn } = vi.hoisted(() => {
	const warn = vi.fn();
	return { warn, useLogger: vi.fn(() => ({ warn })) };
});

vi.mock('../../logger/index.js', () => ({ useLogger }));

let mockBus: BusLocal | BusRedis;

/** Put `useBus()` on the iroh branch. Only the env differs between these tests */
const enableIroh = (
	env: Record<string, unknown> = {},
	endpoint = {} as unknown as IrohEndpoint,
	peers: EndpointAddr[] = [],
) => {
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(irohReady).mockResolvedValue({ endpoint, peers, router: new IrohRouter(endpoint) });
	vi.mocked(useEnv).mockReturnValue(env as any);
};

beforeEach(() => {
	mockBus = {} as unknown as BusLocal;
	vi.mocked(createBus).mockReturnValue(mockBus as any);
	vi.mocked(useEnv).mockReturnValue({ REDIS_BUS_NAMESPACE: 'directus:bus' } as any);
	vi.mocked(redisConfigAvailable).mockReturnValue(false);
	vi.mocked(irohConfigAvailable).mockReturnValue(false);
});

afterEach(() => {
	vi.clearAllMocks();
	_cache.bus = undefined;
});

test('Returns existing bus if exists', () => {
	_cache.bus = mockBus;

	const bus = useBus();

	expect(bus).toBe(mockBus);
});

test('Creates Redis based bus if Redis configuration is available', () => {
	const mockRedis = {} as unknown as Redis;
	vi.mocked(redisConfigAvailable).mockReturnValue(true);
	vi.mocked(useRedis).mockReturnValue(mockRedis);

	useBus();

	expect(createBus).toHaveBeenCalledWith({
		type: 'redis',
		redis: mockRedis,
		namespace: 'directus:bus',
	});

	expect(_cache.bus).toBe(mockBus);
});

test('Creates Redis based bus with custom namespace from env', () => {
	const mockRedis = {} as unknown as Redis;
	vi.mocked(redisConfigAvailable).mockReturnValue(true);
	vi.mocked(useRedis).mockReturnValue(mockRedis);
	vi.mocked(useEnv).mockReturnValue({ REDIS_BUS_NAMESPACE: 'tenant1:bus' } as any);

	useBus();

	expect(createBus).toHaveBeenCalledWith({
		type: 'redis',
		redis: mockRedis,
		namespace: 'tenant1:bus',
	});
});

test('Creates Local bus if neither Redis nor iroh configuration is available', () => {
	useBus();

	expect(createBus).toHaveBeenCalledWith({
		type: 'local',
	});

	expect(_cache.bus).toBe(mockBus);
});

test('Returns created bus', () => {
	const bus = useBus();

	expect(bus).toBe(_cache.bus);
	expect(bus).toBe(mockBus);
});

test('Creates iroh based bus if iroh configuration is available', async () => {
	const mockEndpoint = {} as unknown as IrohEndpoint;
	const mockPeers = [] as EndpointAddr[];
	enableIroh({}, mockEndpoint, mockPeers);

	useBus();

	expect(createBus).toHaveBeenCalledWith(
		expect.objectContaining({
			type: 'iroh',
			namespace: 'directus:bus',
			alpn: DEFAULT_ALPN,
		}),
	);

	// Handed over unresolved, so the bus can be built before the endpoint has finished binding
	const config = vi.mocked(createBus).mock.calls[0]![0] as { endpoint: unknown; peers: unknown };
	await expect(config.endpoint).resolves.toBe(mockEndpoint);
	await expect(config.peers).resolves.toBe(mockPeers);

	expect(_cache.bus).toBe(mockBus);
});

test('Creates iroh based bus with custom namespace and alpn from env', () => {
	enableIroh({ IROH_BUS_NAMESPACE: 'tenant1:bus', IROH_ALPN: 'directus/bus/9' });

	useBus();

	expect(createBus).toHaveBeenCalledWith(expect.objectContaining({ namespace: 'tenant1:bus', alpn: 'directus/bus/9' }));
});

test('Falls back to the ALPN the endpoint was bound on', () => {
	enableIroh();

	useBus();

	// The endpoint advertises this exact string; a bus dialling a different one is never accepted
	expect(vi.mocked(createBus).mock.calls[0]![0]).toHaveProperty('alpn', DEFAULT_ALPN);
});

test('Redis takes precedence when both transports are configured', () => {
	vi.mocked(redisConfigAvailable).mockReturnValue(true);
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(useRedis).mockReturnValue({} as unknown as Redis);

	useBus();

	expect(vi.mocked(createBus).mock.calls[0]![0]!.type).toBe('redis');
	expect(irohReady).not.toHaveBeenCalled();
});

test('Does not touch the logger while building the iroh bus', () => {
	// `useLogger()` constructs a `LogsStream`, which itself calls `useBus()`. Resolving the logger
	// eagerly here recurses until the stack overflows, so the handler has to look it up lazily
	enableIroh();

	useBus();

	expect(useLogger).not.toHaveBeenCalled();

	// ...and only then, when something actually goes wrong
	vi.mocked(createBus).mock.calls[0]![0]!.onError!(new Error('dial failed'));

	expect(useLogger).toHaveBeenCalled();
	expect(warn).toHaveBeenCalledWith(expect.any(Error), 'Iroh bus transport error');
});

test('destroyBus tears the bus down and clears the cache', async () => {
	const destroy = vi.fn();
	_cache.bus = { destroy } as unknown as BusLocal;

	await destroyBus();

	expect(destroy).toHaveBeenCalled();
	expect(_cache.bus).toBeUndefined();
});

test('destroyBus is safe when no bus was ever created', async () => {
	await expect(destroyBus()).resolves.toBeUndefined();
});
