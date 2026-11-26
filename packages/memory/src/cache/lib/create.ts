import type { CacheConfig } from '../types/config.js';
import { CacheLocalBus } from './local-bus.js';
import { CacheLocal } from './local.js';
import { CacheMulti } from './multi.js';
import { CacheRedis } from './redis.js';

export const createCache = (config: CacheConfig): CacheLocal | CacheRedis | CacheMulti | CacheLocalBus => {
	if (config.type === 'local') {
		return new CacheLocal(config);
	}

	if (config.type === 'redis') {
		return new CacheRedis(config);
	}

	if (config.type === 'multi') {
		return new CacheMulti(config);
	}

	if (config.type === 'local-bus') {
		return new CacheLocalBus(config);
	}

	throw new Error(`Invalid Cache configuration: Type does not exist.`);
};
