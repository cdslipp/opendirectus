import getDatabase from '../database/index.js';
import emitter from '../emitter.js';
import { useLogger } from '../logger/index.js';
import { getSchema } from '../utils/get-schema.js';
import { type SyncAction, SyncLog, type SyncLogEntry } from './log.js';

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
 * Append every write to a synced collection (any field with a non-empty `sync`) to
 * `directus_sync_log`. Runs after commit, see "Known gap" in LOCAL_FIRST_SYNC.md.
 */
export function registerSyncLogHooks(): void {
	if (registered) return;
	registered = true;

	const logger = useLogger();

	const record = async (collection: string, keys: unknown[], action: SyncAction) => {
		try {
			const schema = await getSchema();
			const fields = Object.values(schema.collections[collection]?.fields ?? {});

			if (fields.some((field) => field.sync.length > 0) === false) return;

			const log = new SyncLog(getDatabase());

			for (const key of keys) {
				const entry = await log.append(collection, String(key), action);

				for (const listener of listeners) listener(entry);
			}
		} catch (error) {
			logger.warn(error, 'Failed to record %s on %s in the sync log', action, collection);
		}
	};

	const enqueue = (collection: unknown, keys: unknown[], action: SyncAction) => {
		queue = queue.then(() => record(String(collection), keys, action));
	};

	emitter.onAction('items.create', (meta) => enqueue(meta['collection'], [meta['key']], 'upsert'));
	emitter.onAction('items.update', (meta) => enqueue(meta['collection'], toArray(meta['keys']), 'upsert'));

	emitter.onAction('items.delete', (meta) =>
		enqueue(meta['collection'], toArray(meta['keys'] ?? meta['payload']), 'delete'),
	);
}

function toArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}
