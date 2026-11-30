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
	/** The id of the node that made the change; `null` only when the log doesn't know its own node's id */
	origin: string | null;
}

interface Row {
	seq: number | string;
	collection: string;
	item_key: string;
	action: SyncAction;
	timestamp: Date | string | number;
	origin: string | null;
}

/**
 * The local-first change index, `directus_sync_log` (LOCAL_FIRST_SYNC.md). It records which keys
 * changed, never their data: the current value is read when it's served.
 */
export class SyncLog {
	/**
	 * @param self This node's id: the default `origin` of an append, and the origin of entries logged
	 * before origins were recorded (those are `null` in the table)
	 */
	constructor(
		private knex: Knex,
		private self: string | null = null,
	) {}

	/** Record a change and return its `seq`. `origin` is this node unless the change is replicated. */
	async append(
		collection: string,
		key: string,
		action: SyncAction,
		origin: string | null = this.self,
	): Promise<SyncLogEntry> {
		const timestamp = new Date();

		const [inserted] = await this.knex(TABLE)
			.insert({ collection, item_key: key, action, timestamp, origin })
			.returning('seq');

		const seq = Number(typeof inserted === 'object' && inserted !== null ? inserted.seq : inserted);

		return { seq, collection, key, action, timestamp: timestamp.toISOString(), origin };
	}

	/** The highest `seq`, optionally within some collections and one origin, or 0 when there is none. */
	async head(collections?: string[], origin?: string): Promise<number> {
		const query = this.knex(TABLE).max<{ max: number | string | null }>('seq as max');
		if (collections) query.whereIn('collection', collections);
		if (origin !== undefined) this.whereOrigin(query, origin);

		const row = await query.first();
		return row?.max ? Number(row.max) : 0;
	}

	/**
	 * State, not history: one entry per (collection, key) changed after `since`, carrying its highest
	 * `seq`, ordered by that `seq`. At most `limit` entries; `more` says whether others remain.
	 * With `origin`, only that node's changes, so a peer can keep one cursor per origin.
	 */
	async changesSince(
		since: number,
		collections: string[],
		limit: number,
		origin?: string,
	): Promise<{ entries: SyncLogEntry[]; more: boolean }> {
		if (collections.length === 0) return { entries: [], more: false };

		const latest = this.knex(TABLE)
			.max('seq as seq')
			.where('seq', '>', since)
			.whereIn('collection', collections)
			.groupBy('collection', 'item_key')
			.as('latest');

		if (origin !== undefined) this.whereOrigin(latest, origin);

		const rows = await this.knex<Row>(`${TABLE} as log`)
			.join(latest, 'log.seq', 'latest.seq')
			.select('log.seq', 'log.collection', 'log.item_key', 'log.action', 'log.timestamp', 'log.origin')
			.orderBy('log.seq', 'asc')
			.limit(limit + 1);

		return { entries: rows.slice(0, limit).map((row) => this.toEntry(row)), more: rows.length > limit };
	}

	/** Entries without an origin predate origins and are this node's own. */
	private whereOrigin(query: Knex.QueryBuilder, origin: string): void {
		query.where((where) => {
			where.where('origin', origin);
			if (origin === this.self) where.orWhereNull('origin');
		});
	}

	private toEntry(row: Row): SyncLogEntry {
		return {
			seq: Number(row.seq),
			collection: row.collection,
			key: row.item_key,
			action: row.action,
			timestamp: toDate(row.timestamp).toISOString(),
			origin: row.origin ?? this.self,
		};
	}
}

/** Drivers return a timestamp as a Date, an ISO string, or (sqlite) epoch milliseconds. */
function toDate(value: Date | string | number): Date {
	if (value instanceof Date) return value;
	if (typeof value === 'number' || /^\d+$/.test(value)) return new Date(Number(value));
	return new Date(value);
}
