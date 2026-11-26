import { useEnv } from '@directus/env';
import { Redis } from 'ioredis';
import type { Knex } from 'knex';
import getDatabase from './database/index.js';
import { irohConfigAvailable } from './iroh/index.js';
import { getConfigFromEnv } from './utils/get-config-from-env.js';

export interface SynchronizationManager {
	set(key: string, value: string | number): Promise<void>;
	get(key: string): Promise<string | null>;
	delete(key: string): Promise<void>;
	exists(key: string): Promise<boolean>;
	setGreaterThan(key: string, value: number): Promise<boolean>;
}

const SYNC_TABLE = 'directus_synchronization';

let synchronizationManager: SynchronizationManager | undefined;

export function getSynchronizationManager(): SynchronizationManager {
	if (synchronizationManager) return synchronizationManager;

	const env = useEnv();
	const store = env['SYNCHRONIZATION_STORE'] as string | undefined;

	if (store === 'redis') {
		synchronizationManager = new SynchronizationManagerRedis();
	} else if (store === 'database' || (!store && irohConfigAvailable())) {
		synchronizationManager = new SynchronizationManagerDatabase();
	} else {
		synchronizationManager = new SynchronizationManagerMemory();
	}

	return synchronizationManager;
}

/** @internal Exposed for tests to clear the cached singleton between runs */
export function resetSynchronizationManager(): void {
	synchronizationManager = undefined;
}

class SynchronizationManagerMemory implements SynchronizationManager {
	private store: Record<string, string>;

	constructor() {
		this.store = {};
	}

	public async set(key: string, value: string | number): Promise<void> {
		this.setSync(key, value);
	}

	public async get(key: string): Promise<string | null> {
		return this.getSync(key);
	}

	public async delete(key: string): Promise<void> {
		this.deleteSync(key);
	}

	public async exists(key: string): Promise<boolean> {
		return this.existsSync(key);
	}

	public async setGreaterThan(key: string, value: number): Promise<boolean> {
		if (this.existsSync(key)) {
			const oldValue = Number(this.getSync(key));

			if (value <= oldValue) {
				return false;
			}
		}

		this.setSync(key, value);

		return true;
	}

	private setSync(key: string, value: string | number): void {
		this.store[key] = String(value);
	}

	private getSync(key: string): string | null {
		return this.store[key] ?? null;
	}

	private deleteSync(key: string): void {
		delete this.store[key];
	}

	private existsSync(key: string): boolean {
		return key in this.store;
	}
}

const SET_GREATER_THAN_SCRIPT = `
  local key = KEYS[1]
  local value = tonumber(ARGV[1])

  if redis.call("EXISTS", key) == 1 then
    local oldValue = tonumber(redis.call('GET', key))

    if value <= oldValue then
      return false
    end
  end

  redis.call('SET', key, value)

  return true
`;

class SynchronizationManagerRedis implements SynchronizationManager {
	private namespace: string;
	private client: Redis;

	constructor() {
		const env = useEnv();
		const config = getConfigFromEnv('REDIS');

		this.client = new Redis(env['REDIS'] ?? config);
		this.namespace = (env['SYNCHRONIZATION_NAMESPACE'] as string) ?? 'directus-sync';

		this.client.defineCommand('setGreaterThan', {
			numberOfKeys: 1,
			lua: SET_GREATER_THAN_SCRIPT,
		});
	}

	public async set(key: string, value: string | number): Promise<void> {
		await this.client.set(this.getNamespacedKey(key), value);
	}

	public get(key: string): Promise<string | null> {
		return this.client.get(this.getNamespacedKey(key));
	}

	public async delete(key: string): Promise<void> {
		await this.client.del(this.getNamespacedKey(key));
	}

	public async exists(key: string): Promise<boolean> {
		const doesExist = await this.client.exists(this.getNamespacedKey(key));

		return doesExist === 1;
	}

	public async setGreaterThan(key: string, value: number): Promise<boolean> {
		const client = this.client as Redis & {
			setGreaterThan(key: string, value: number): Promise<number>;
		};

		const wasSet = await client.setGreaterThan(this.getNamespacedKey(key), value);

		return wasSet === 1;
	}

	private getNamespacedKey(key: string): string {
		return `${this.namespace}:${key}`;
	}
}

/**
 * Database-backed synchronization store for Redis-free multi-node deployments (e.g. iroh clusters).
 *
 * Uses atomic conditional updates + insert-on-miss in `directus_synchronization` so scheduled jobs
 * and clocks deduplicate cleanly across nodes on SQLite, PostgreSQL, MySQL, MariaDB, MSSQL, etc.
 */
export class SynchronizationManagerDatabase implements SynchronizationManager {
	private namespace: string;
	private database: Knex;

	constructor(database?: Knex, namespace?: string) {
		const env = useEnv();

		this.database = database ?? getDatabase();
		this.namespace = namespace ?? (env['SYNCHRONIZATION_NAMESPACE'] as string) ?? 'directus-sync';
	}

	public async set(key: string, value: string | number): Promise<void> {
		const namespaced = this.getNamespacedKey(key);
		const strValue = String(value);
		const numValue = typeof value === 'number' && Number.isFinite(value) ? value : null;

		const updated = await this.database(SYNC_TABLE)
			.where({ key: namespaced })
			.update({ value: strValue, numeric_value: numValue });

		if (updated > 0) return;

		try {
			await this.database(SYNC_TABLE).insert({ key: namespaced, value: strValue, numeric_value: numValue });
		} catch {
			// Concurrent insert won the race — overwrite with our value
			await this.database(SYNC_TABLE).where({ key: namespaced }).update({ value: strValue, numeric_value: numValue });
		}
	}

	public async get(key: string): Promise<string | null> {
		const row = await this.database(SYNC_TABLE)
			.select('value')
			.where({ key: this.getNamespacedKey(key) })
			.first();

		return row ? String(row.value) : null;
	}

	public async delete(key: string): Promise<void> {
		await this.database(SYNC_TABLE)
			.where({ key: this.getNamespacedKey(key) })
			.delete();
	}

	public async exists(key: string): Promise<boolean> {
		const row = await this.database(SYNC_TABLE)
			.select('key')
			.where({ key: this.getNamespacedKey(key) })
			.first();

		return row !== undefined;
	}

	public async setGreaterThan(key: string, value: number): Promise<boolean> {
		const namespaced = this.getNamespacedKey(key);
		const strValue = String(value);

		// Fast path: atomically advance an existing row only if strictly smaller
		const updated = await this.updateIfSmaller(namespaced, strValue, value);

		if (updated > 0) return true;

		// Either the row does not exist yet or its numeric_value is already >= value.
		// Attempting an insert resolves both cases atomically via the primary key constraint.
		try {
			await this.database(SYNC_TABLE).insert({ key: namespaced, value: strValue, numeric_value: value });
			return true;
		} catch {
			// Row already exists (or a concurrent node inserted first); re-check once in case a
			// concurrent insert wrote a smaller value
			return (await this.updateIfSmaller(namespaced, strValue, value)) > 0;
		}
	}

	private updateIfSmaller(key: string, strValue: string, value: number): Promise<number> {
		return this.database(SYNC_TABLE)
			.where({ key })
			.andWhere((qb) => {
				qb.whereNull('numeric_value').orWhere('numeric_value', '<', value);
			})
			.update({ value: strValue, numeric_value: value });
	}

	private getNamespacedKey(key: string): string {
		return `${this.namespace}:${key}`;
	}
}

export class SynchronizedClock {
	private key: string;
	private synchronizationManager: SynchronizationManager;

	constructor(id: string) {
		this.key = `clock:${id}`;
		this.synchronizationManager = getSynchronizationManager();
	}

	public async set(timestamp: number): Promise<boolean> {
		const wasSet = await this.synchronizationManager.setGreaterThan(this.key, timestamp);

		return wasSet;
	}

	public async reset(): Promise<void> {
		await this.synchronizationManager.delete(this.key);
	}
}
