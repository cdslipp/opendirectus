import { useEnv } from '@directus/env';
import { type Bus, defineCache } from '@directus/memory';
import type { Redis } from 'ioredis';
import { beforeEach, expect, test, vi } from 'vitest';
import { useBus } from '../bus/index.js';
import { irohConfigAvailable } from '../iroh/index.js';
import { redisConfigAvailable, useRedis } from '../redis/index.js';

vi.mock('@directus/env');
vi.mock('@directus/memory');
vi.mock('../bus/index.js');
vi.mock('../iroh/index.js');
vi.mock('../redis/index.js');

// The config is chosen when the module is evaluated, so each test imports a fresh copy
const load = async () => {
	vi.resetModules();
	await import('./cache.js');
	return vi.mocked(defineCache).mock.lastCall?.[0];
};

beforeEach(() => {
	vi.clearAllMocks();
	vi.mocked(useEnv).mockReturnValue({} as any);
	vi.mocked(redisConfigAvailable).mockReturnValue(false);
	vi.mocked(irohConfigAvailable).mockReturnValue(false);
});

test('Uses a local-only cache when no transport is configured', async () => {
	expect(await load()).toEqual({ type: 'local', maxKeys: 500 });
	expect(useBus).not.toHaveBeenCalled();
});

test('Uses a multi-stage cache when Redis is configured', async () => {
	const redis = {} as unknown as Redis;
	vi.mocked(redisConfigAvailable).mockReturnValue(true);
	vi.mocked(useRedis).mockReturnValue(redis);

	expect(await load()).toMatchObject({ type: 'multi', redis: { namespace: 'permissions', redis } });
});

test('Prefers Redis when both transports are configured', async () => {
	vi.mocked(redisConfigAvailable).mockReturnValue(true);
	vi.mocked(irohConfigAvailable).mockReturnValue(true);

	expect(await load()).toMatchObject({ type: 'multi' });
});

test('Propagates invalidations over the shared bus when iroh is configured', async () => {
	const bus = {} as unknown as Bus;
	vi.mocked(irohConfigAvailable).mockReturnValue(true);
	vi.mocked(useBus).mockReturnValue(bus);

	expect(await load()).toEqual({
		type: 'local-bus',
		local: { maxKeys: 500 },
		bus,
		channel: 'permissions-cache',
	});
});

test('clearLocalCache prefers clearLocal so bus subscribers do not re-broadcast', async () => {
	const clearLocal = vi.fn(async () => {});
	const clear = vi.fn(async () => {});

	vi.mocked(defineCache).mockReturnValue(() => ({ clearLocal, clear }) as any);
	vi.resetModules();

	const { clearLocalCache } = await import('./cache.js');
	await clearLocalCache();

	expect(clearLocal).toHaveBeenCalledTimes(1);
	expect(clear).not.toHaveBeenCalled();
});
