import { expect, test, vi } from 'vitest';
import type { CacheConfig } from '../index.js';
import { createCache } from './create.js';
import { CacheLocalBus } from './local-bus.js';
import { CacheLocal } from './local.js';
import { CacheMulti } from './multi.js';
import { CacheRedis } from './redis.js';

vi.mock('./local.js');
vi.mock('./redis.js');
vi.mock('./multi.js');
vi.mock('./local-bus.js');

test('Creates local cache for type local', () => {
	const config = { type: 'local' } as unknown as CacheConfig;

	const cache = createCache(config);
	expect(CacheLocal).toHaveBeenCalledWith(config);
	expect(cache).toBeInstanceOf(CacheLocal);
});

test('Creates redis cache for type redis', () => {
	const config = { type: 'redis' } as unknown as CacheConfig;

	const cache = createCache(config);
	expect(CacheRedis).toHaveBeenCalledWith(config);
	expect(cache).toBeInstanceOf(CacheRedis);
});

test('Creates multi cache for type multi', () => {
	const config = { type: 'multi' } as unknown as CacheConfig;

	const cache = createCache(config);
	expect(CacheMulti).toHaveBeenCalledWith(config);
	expect(cache).toBeInstanceOf(CacheMulti);
});

test('Creates local-bus cache for type local-bus', () => {
	const config = { type: 'local-bus' } as unknown as CacheConfig;

	const cache = createCache(config);
	expect(CacheLocalBus).toHaveBeenCalledWith(config);
	expect(cache).toBeInstanceOf(CacheLocalBus);
});

test('Throws an error for unknown types', () => {
	const config = { type: 'WRONG' } as unknown as CacheConfig;

	expect(() => createCache(config)).toThrowError();
});
