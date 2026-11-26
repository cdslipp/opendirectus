import { processId } from '@directus/utils/node';
import type { Bus } from '../../bus/index.js';
import type { Lock } from '../../kv/types/lock.js';
import type { Cache } from '../types/class.js';
import type { CacheConfigLocalBus } from '../types/config.js';
import { CacheLocal } from './local.js';
import type { CacheMultiMessageClear } from './multi.js';

/**
 * In-memory cache on every node, kept coherent by broadcasting invalidations over a bus.
 *
 * For values each node can recompute on its own from shared state (the database), where what has to
 * be distributed is only the fact that a value went stale. Unlike `CacheMulti` there is no shared L2,
 * so it needs a bus but no Redis — which is what lets a cluster on the iroh bus keep its permission
 * cache correct.
 *
 * @NOTE `set` deliberately does not broadcast. Every node fills its own cache on a miss, so a
 * broadcast on `set` would evict the key on every other node, whose refill would evict it here, and
 * a hot key would ping-pong between nodes indefinitely. Only `delete` and `clear` — the operations
 * that mean "this is stale" — are propagated.
 */
export class CacheLocalBus implements Cache {
	processId: string = processId();

	local: CacheLocal;
	bus: Bus;
	channel: string;

	constructor(config: Omit<CacheConfigLocalBus, 'type'>) {
		this.local = new CacheLocal(config.local);
		this.bus = config.bus;
		this.channel = config.channel;

		// Explicitly wrap the function in a lambda to preserve the `this` context
		void this.bus.subscribe<CacheMultiMessageClear>(this.channel, (payload) => this.onMessageClear(payload));
	}

	async get<T = unknown>(key: string): Promise<T | undefined> {
		return await this.local.get<T>(key);
	}

	async set(key: string, value: unknown): Promise<void> {
		await this.local.set(key, value);
	}

	async delete(key: string): Promise<void> {
		await this.local.delete(key);
		await this.clearOthers(key);
	}

	async has(key: string): Promise<boolean> {
		return await this.local.has(key);
	}

	async clear(): Promise<void> {
		await this.local.clear();
		await this.clearOthers();
	}

	/** Clear only this process's local store without broadcasting an invalidation over the bus. */
	async clearLocal(): Promise<void> {
		await this.local.clear();
	}

	/**
	 * @NOTE locks are process-local. There is no shared store to hold a cluster-wide lock in
	 */
	async acquireLock(key: string): Promise<Lock> {
		return await this.local.acquireLock(key);
	}

	async usingLock<T>(key: string, callback: () => Promise<T>): Promise<T> {
		return await this.local.usingLock(key, callback);
	}

	private async clearOthers(key?: string) {
		const message: CacheMultiMessageClear = { type: 'clear', origin: this.processId };

		if (key !== undefined) message.key = key;

		await this.bus.publish(this.channel, message);
	}

	private async onMessageClear(payload: CacheMultiMessageClear) {
		// The publishing process already cleared itself, and the bus echoes to its own subscribers
		if (payload.origin === this.processId) return;

		if (payload.key !== undefined) {
			await this.local.delete(payload.key);
		} else {
			await this.local.clear();
		}
	}
}
