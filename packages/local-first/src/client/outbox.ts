import { quoteIdentifier } from '../emit-sqlite.js';
import type { LocalCollection } from '../types.js';
import type { SqlDriver } from './driver.js';
import { transaction } from './meta.js';
import { type Item, remove, toRow, upsert, upsertRow } from './rows.js';

export type WriteAction = 'create' | 'update' | 'delete';

/** A write the server rejected for good */
export type FailedWrite = {
	id: number;
	collection: string;
	action: WriteAction;
	key: string;
	/** As queued; `null` for a delete */
	values: Record<string, unknown> | null;
	error: string;
	createdAt: string;
};

export type PushReport = {
	/** Writes the server accepted */
	sent: number;
	/** Writes the server rejected, now marked failed */
	failed: number;
	/** Writes still waiting: the push stopped before them */
	pending: number;
	/** Values left out of a request because the field is no longer in the schema */
	droppedFields: number;
};

export type Outbox = {
	write(collection: string, action: WriteAction, key: string | number, values?: Item): Promise<void>;
	push(): Promise<PushReport>;
	failed(): Promise<FailedWrite[]>;
	discard(id: number): Promise<void>;
};

type OutboxOptions = {
	db: SqlDriver;
	collections: Map<string, LocalCollection>;
	/** An authenticated request to the Directus API */
	send: (method: string, path: string, body?: unknown) => Promise<Response>;
};

type Entry = {
	id: number;
	collection: string;
	action: WriteAction;
	item_key: string;
	payload: string | null;
};

const METHODS: Record<WriteAction, string> = { create: 'POST', update: 'PATCH', delete: 'DELETE' };

/** Client errors that a later attempt can get past */
const RETRYABLE = new Set([401, 408, 429]);

/** Whether the server refused a request for good. Anything else but success is worth retrying. */
function isRejection(status: number): boolean {
	return status >= 400 && status < 500 && !RETRYABLE.has(status);
}

/** Not part of the projection, so `migrate` never touches it. */
async function createTable(db: SqlDriver): Promise<void> {
	await db.exec(
		'CREATE TABLE IF NOT EXISTS "_outbox" (id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT, ' +
			'action TEXT, item_key TEXT, payload TEXT, status TEXT, error TEXT, created_at TEXT)',
	);
}

/** The keys of a collection with a write that has yet to reach the server. */
export async function pendingKeys(db: SqlDriver, collection: string): Promise<Set<string>> {
	await createTable(db);

	const rows = await db.all<{ item_key: string }>(
		`SELECT item_key FROM "_outbox" WHERE collection = ? AND status = 'pending'`,
		[collection],
	);

	return new Set(rows.map((row) => row.item_key));
}

/**
 * Local writes, queued until the server has them.
 * See LOCAL_FIRST_SYNC.md, "Client".
 */
export function createOutbox({ db, collections, send }: OutboxOptions): Outbox {
	/** Change the local row the way the server is expected to. */
	async function applyLocally(
		collection: LocalCollection,
		action: WriteAction,
		key: string,
		values: Item,
	): Promise<void> {
		if (action === 'delete') return remove(db, collection, key);

		const { primary } = collection;
		const converted = toRow(collection, { ...values, [primary]: key });
		const changed = Object.fromEntries([primary, ...Object.keys(values)].map((field) => [field, converted[field]]));
		const columns = collection.fields.map(({ field }) => quoteIdentifier(field)).join(', ');

		const [current] = await db.all<Item>(
			`SELECT ${columns} FROM ${quoteIdentifier(collection.collection)} WHERE ${quoteIdentifier(primary)} = ?`,
			[key],
		);

		await upsertRow(db, collection, { ...current, ...changed });
	}

	async function write(name: string, action: WriteAction, key: string | number, values: Item = {}): Promise<void> {
		const collection = collections.get(name);

		if (!collection) throw new Error(`Collection "${name}" is not in the local schema`);

		if (key === undefined || key === null || key === '') {
			throw new Error(`Cannot ${action} an item in "${name}" without its primary key`);
		}

		if (action === 'create') assertCreatable(collection);

		const payload = action === 'delete' ? null : pickValues(collection, values);

		await transaction(db, async () => {
			await createTable(db);
			await applyLocally(collection, action, String(key), payload ?? {});

			await db.exec(
				`INSERT INTO "_outbox" (collection, action, item_key, payload, status, created_at) ` +
					`VALUES (?, ?, ?, ?, 'pending', ?)`,
				[name, action, String(key), payload && JSON.stringify(payload), new Date().toISOString()],
			);
		});
	}

	/** `null` when the server could not be reached */
	async function attempt(method: string, path: string, body?: unknown): Promise<Response | null> {
		try {
			return await send(method, path, body);
		} catch {
			return null;
		}
	}

	/** Read from the outbox between transactions, so no uncommitted write is seen. */
	async function select<T>(sql: string): Promise<T[]> {
		let rows: T[] = [];

		await transaction(db, async () => {
			await createTable(db);
			rows = await db.all<T>(sql);
		});

		return rows;
	}

	async function markFailed(id: number, error: string): Promise<void> {
		await db.exec(`UPDATE "_outbox" SET status = 'failed', error = ? WHERE id = ?`, [error, id]);
	}

	/**
	 * Mark a rejected write as failed and make the local row match the server's again.
	 * Resolves to `false`, leaving the write pending, when the item cannot be fetched right now.
	 */
	async function reject(collection: LocalCollection, entry: Entry, error: string): Promise<boolean> {
		const path = `${itemsPath(entry.collection)}/${encodeURIComponent(entry.item_key)}?fields=*`;
		const response = await attempt('GET', path);

		if (!response || (!response.ok && !isRejection(response.status))) return false;

		// `null`: gone or hidden. `undefined`: no answer either way, so the row stays as it is.
		let item: Item | null | undefined;

		if (response.ok) {
			const body = (await response.json().catch(() => null)) as { data: Item | null } | null;

			if (!body) return false;

			item = body.data;
		} else if (response.status === 403 || response.status === 404) {
			item = null;
		}

		await transaction(db, async () => {
			await markFailed(entry.id, error);

			// A later write to this item is still on its way, and its local edit has to survive.
			if ((await pendingKeys(db, entry.collection)).has(entry.item_key)) return;

			if (item === null) await remove(db, collection, entry.item_key);
			else if (item) await upsert(db, collection, item);
		});

		return true;
	}

	/** Send one write. Resolves to `false` when the push has to stop at it. */
	async function replay(entry: Entry, report: PushReport): Promise<boolean> {
		const collection = collections.get(entry.collection);

		if (!collection) {
			const error = `Collection "${entry.collection}" is no longer in the local schema`;
			await transaction(db, () => markFailed(entry.id, error));
			report.failed++;
			return true;
		}

		let body: Item | undefined;
		let dropped = 0;

		if (entry.payload !== null) {
			const queued = Object.entries(JSON.parse(entry.payload) as Item);
			const known = new Set(collection.fields.map(({ field }) => field));
			const kept = queued.filter(([field]) => known.has(field) && field !== collection.primary);

			dropped = queued.length - kept.length;
			body = Object.fromEntries(kept);

			if (entry.action === 'create') body[collection.primary] = entry.item_key;
		}

		// Only a create goes to the collection. A singleton is also updated there, without a key.
		const toCollection = entry.action === 'create' || (entry.action === 'update' && collection.singleton);
		const suffix = toCollection ? '' : `/${encodeURIComponent(entry.item_key)}`;
		const path = `${itemsPath(entry.collection)}${suffix}`;
		const method = METHODS[entry.action];
		const response = await attempt(method, path, body);

		if (!response) return false;

		if (response.ok) {
			await transaction(db, () => db.exec('DELETE FROM "_outbox" WHERE id = ?', [entry.id]));
			report.sent++;
		} else if (isRejection(response.status)) {
			const error = await errorMessage(response, `${method} ${path} failed with status ${response.status}`);

			if (!(await reject(collection, entry, error))) return false;

			report.failed++;
		} else {
			return false;
		}

		report.droppedFields += dropped;
		return true;
	}

	return {
		write,

		async push() {
			const report: PushReport = { sent: 0, failed: 0, pending: 0, droppedFields: 0 };

			for (;;) {
				const [entry] = await select<Entry>(`SELECT * FROM "_outbox" WHERE status = 'pending' ORDER BY id LIMIT 1`);

				if (!entry || !(await replay(entry, report))) break;
			}

			const [count] = await select<{ pending: number }>(
				`SELECT COUNT(*) AS pending FROM "_outbox" WHERE status = 'pending'`,
			);

			report.pending = count!.pending;

			return report;
		},

		async failed() {
			const entries = await select<Entry & { error: string; created_at: string }>(
				`SELECT * FROM "_outbox" WHERE status = 'failed' ORDER BY id`,
			);

			return entries.map((entry) => ({
				id: entry.id,
				collection: entry.collection,
				action: entry.action,
				key: entry.item_key,
				values: entry.payload === null ? null : (JSON.parse(entry.payload) as Item),
				error: entry.error,
				createdAt: entry.created_at,
			}));
		},

		async discard(id) {
			await transaction(db, async () => {
				await createTable(db);
				// Never a pending one: its local edit would stay, with nothing left to correct it.
				await db.exec(`DELETE FROM "_outbox" WHERE id = ? AND status = 'failed'`, [id]);
			});
		},
	};
}

/** An offline create needs a key the server will accept, which rules out its own sequence. */
function assertCreatable({ collection, primary, singleton, fields }: LocalCollection): void {
	if (singleton) throw new Error(`Cannot create an item in the singleton "${collection}": update it instead`);

	const { type } = fields.find(({ field }) => field === primary)!;

	if (type === 'integer' || type === 'bigInteger') {
		throw new Error(
			`Cannot create an item in "${collection}" offline: its primary key "${primary}" is of type "${type}". ` +
				'Use a uuid primary key for collections created offline.',
		);
	}
}

/** The values to queue: every one but the primary key, which `write` takes separately. */
function pickValues({ collection, primary, fields }: LocalCollection, values: Item): Item {
	const known = new Set(fields.map(({ field }) => field));
	const entries = Object.entries(values).filter(([, value]) => value !== undefined);
	const unknown = entries.map(([field]) => field).filter((field) => !known.has(field));

	if (unknown.length > 0) {
		throw new Error(`Collection "${collection}" has no local field "${unknown.join('", "')}"`);
	}

	return Object.fromEntries(entries.filter(([field]) => field !== primary));
}

function itemsPath(collection: string): string {
	return `/items/${encodeURIComponent(collection)}`;
}

/** The messages of a Directus error response, or `fallback` when it has none. */
async function errorMessage(response: Response, fallback: string): Promise<string> {
	const body = (await response.json().catch(() => null)) as { errors?: { message?: string }[] } | null;
	const messages = body?.errors?.map(({ message }) => message).filter(Boolean);

	return messages?.join(', ') || fallback;
}
