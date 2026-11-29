import type { Knex } from 'knex';

const TABLE = 'directus_sync_log';

export type SyncAction = 'upsert' | 'delete';

export interface SyncLogEntry {
	seq: number;
	collection: string;
	key: string;
	action: SyncAction;
	/** ISO 8601 */
	timestamp: string;
}

interface Row {
	seq: number | string;
	collection: string;
	item_key: string;
	action: SyncAction;
	timestamp: Date | string | number;
}

/**
 * The local-first change index, `directus_sync_log` (LOCAL_FIRST_SYNC.md). It records which keys
 * changed, never their data: the current value is read when it's served.
 */
export class SyncLog {
	constructor(private knex: Knex) {}

	/** Record a change and return its `seq`. */
	async append(collection: string, key: string, action: SyncAction): Promise<SyncLogEntry> {
		const timestamp = new Date();

		const [inserted] = await this.knex(TABLE).insert({ collection, item_key: key, action, timestamp }).returning('seq');

		const seq = Number(typeof inserted === 'object' && inserted !== null ? inserted.seq : inserted);

		return { seq, collection, key, action, timestamp: timestamp.toISOString() };
	}

	/** The highest `seq`, optionally within some collections, or 0 when there is none. */
	async head(collections?: string[]): Promise<number> {
		const query = this.knex(TABLE).max<{ max: number | string | null }>('seq as max');
		if (collections) query.whereIn('collection', collections);

		const row = await query.first();
		return row?.max ? Number(row.max) : 0;
	}

	/**
	 * State, not history: one entry per (collection, key) changed after `since`, carrying its highest
	 * `seq`, ordered by that `seq`. At most `limit` entries; `more` says whether others remain.
	 */
	async changesSince(
		since: number,
		collections: string[],
		limit: number,
	): Promise<{ entries: SyncLogEntry[]; more: boolean }> {
		if (collections.length === 0) return { entries: [], more: false };

		const latest = this.knex(TABLE)
			.max('seq as seq')
			.where('seq', '>', since)
			.whereIn('collection', collections)
			.groupBy('collection', 'item_key')
			.as('latest');

		const rows = await this.knex<Row>(`${TABLE} as log`)
			.join(latest, 'log.seq', 'latest.seq')
			.select('log.seq', 'log.collection', 'log.item_key', 'log.action', 'log.timestamp')
			.orderBy('log.seq', 'asc')
			.limit(limit + 1);

		return { entries: rows.slice(0, limit).map(toEntry), more: rows.length > limit };
	}
}

function toEntry(row: Row): SyncLogEntry {
	return {
		seq: Number(row.seq),
		collection: row.collection,
		key: row.item_key,
		action: row.action,
		timestamp: toDate(row.timestamp).toISOString(),
	};
}

/** Drivers return a timestamp as a Date, an ISO string, or (sqlite) epoch milliseconds. */
function toDate(value: Date | string | number): Date {
	if (value instanceof Date) return value;
	if (typeof value === 'number' || /^\d+$/.test(value)) return new Date(Number(value));
	return new Date(value);
}
