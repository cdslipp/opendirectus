import { ForbiddenError } from '@directus/errors';
import type { AbstractServiceOptions, EventContext, Item, SchemaOverview } from '@directus/types';
import getDatabase from '../database/index.js';
import emitter from '../emitter.js';
import { useLogger } from '../logger/index.js';
import { createDefaultAccountability } from '../permissions/utils/create-default-accountability.js';
import { ItemsService } from '../services/items.js';
import { getSchema } from '../utils/get-schema.js';
import { type SyncAction, SyncLog, type SyncLogEntry } from './log.js';
import { nodeId, ownersOf, recordOwner } from './node.js';

type Listener = (entry: SyncLogEntry) => void;

const listeners = new Set<Listener>();
let registered = false;

/** Appends run one at a time, so the log keeps the order the writes were reported in. */
let queue: Promise<void> = Promise.resolve();

/** Be told about every change appended to the log, e.g. to push it live. Returns an unsubscribe. */
export function onSyncLogAppend(listener: Listener): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/**
 * An `ItemsService` whose writes apply `origin`'s changes on this replica (NETWORK_NODES.md):
 * they're logged with that origin, take their owner from it, and skip the ownership check. Without
 * an accountability, it writes as an admin.
 */
export function replicationItemsService<T extends Item = Item>(
	collection: string,
	origin: string,
	options: AbstractServiceOptions,
): ItemsService<T> {
	const base = options.accountability ?? createDefaultAccountability({ admin: true });

	return new ItemsService<T>(collection, { ...options, accountability: { ...base, replication: { origin } } });
}

/** Any field with a non-empty `sync`. */
function isSynced(schema: SchemaOverview | null | undefined, collection: string): boolean {
	return Object.values(schema?.collections[collection]?.fields ?? {}).some((field) => field.sync.length > 0);
}

/**
 * Append every write to a synced collection to `directus_sync_log`, with the node it came from, and
 * refuse local writes to rows another node owns. Logging runs after commit, see "Known gap" in
 * LOCAL_FIRST_SYNC.md.
 */
export function registerSyncLogHooks(): void {
	if (registered) return;
	registered = true;

	const logger = useLogger();

	type Write = 'create' | 'update' | 'delete';

	const record = async (collection: string, keys: unknown[], write: Write, origin: string | undefined) => {
		const action: SyncAction = write === 'delete' ? 'delete' : 'upsert';

		try {
			if (isSynced(await getSchema(), collection) === false) return;

			const knex = getDatabase();
			const self = await nodeId();
			const log = new SyncLog(knex, self);

			for (const key of keys.map(String)) {
				// A local create is ours; a replicated row keeps the owner it already has, else its origin's
				if (origin === undefined && write === 'create')
					await recordOwner(knex, collection, key, self, { replace: true });
				if (origin !== undefined && write !== 'delete')
					await recordOwner(knex, collection, key, origin, { replace: false });

				const entry = await log.append(collection, key, action, origin ?? self);

				for (const listener of listeners) listener(entry);
			}
		} catch (error) {
			logger.warn(error, 'Failed to record %s on %s in the sync log', action, collection);
		}
	};

	const enqueue = (meta: Record<string, any>, keys: unknown[], write: Write, context: EventContext) => {
		const origin = context.accountability?.replication?.origin;
		queue = queue.then(() => record(String(meta['collection']), keys, write, origin));
	};

	emitter.onAction('items.create', (meta, context) => enqueue(meta, [meta['key']], 'create', context));
	emitter.onAction('items.update', (meta, context) => enqueue(meta, toArray(meta['keys']), 'update', context));

	emitter.onAction('items.delete', (meta, context) =>
		enqueue(meta, toArray(meta['keys'] ?? meta['payload']), 'delete', context),
	);

	/**
	 * Only the owner accepts writes to a row. REST writes to a row a configured peer owns are
	 * forwarded before they get here (`network/forward.ts`); this refuses the rest.
	 */
	const assertOwned = async (
		collection: string,
		keys: unknown[],
		{ accountability, schema, database }: EventContext,
	) => {
		if (accountability?.replication || keys.length === 0 || isSynced(schema, collection) === false) return;

		// The write's own connection: on sqlite a second one would wait on its open transaction
		const self = await nodeId(database);
		const owners = await ownersOf(database, collection, keys.map(String));

		for (const [key, owner] of owners) {
			if (owner !== self) {
				throw new ForbiddenError({
					reason: `Item "${key}" in "${collection}" is owned by node "${owner}", write to it there`,
				});
			}
		}
	};

	emitter.onFilter('items.create', async (payload, meta, context) => {
		const primary = context.schema?.collections[meta['collection']]?.primary;
		const key = primary ? (payload as Item)[primary] : undefined;

		if (key !== undefined && key !== null) await assertOwned(meta['collection'], [key], context);
		return payload;
	});

	emitter.onFilter('items.update', async (payload, meta, context) => {
		await assertOwned(meta['collection'], toArray(meta['keys']), context);
		return payload;
	});

	emitter.onFilter('items.delete', async (keys, meta, context) => {
		await assertOwned(meta['collection'], toArray(keys), context);
		return keys;
	});
}

function toArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}
