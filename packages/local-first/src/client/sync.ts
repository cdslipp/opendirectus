import { quoteIdentifier } from '../emit-sqlite.js';
import { hashSchema } from '../hash.js';
import type { LocalCollection, LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { cursorKey, readMeta, transaction, writeMeta } from './meta.js';

export type SyncOptions = {
	/** A database that `migrate` has brought up to `schema` */
	db: SqlDriver;
	schema: LocalSchema;
	/** The Directus URL */
	url: string;
	/** Defaults to `schema.target` */
	target?: string;
	/** Asked before every request; `null` sends it unauthenticated */
	token: () => string | null | Promise<string | null>;
	fetch?: typeof fetch;
	/** Rows or changes per request. The server's `QUERY_LIMIT_MAX` must allow it. */
	pageSize?: number;
};

export type PullReport = {
	/** Collections that completed their initial sync */
	initial: string[];
	/** Changes applied from the change feed, deletes included */
	changes: number;
	/** How many of `changes` were deletes */
	deletes: number;
	/** The user's permissions changed: every cursor was deleted, so pull again to resync */
	resynced: boolean;
};

/** The server's schema for the target is not the one this app was built with: the app needs an update. */
export class SchemaMismatchError extends Error {
	override name = 'SchemaMismatchError';

	constructor(
		readonly localHash: string,
		readonly serverHash: string,
	) {
		super(`The server's schema (${serverHash}) differs from the local one (${localHash}): the app needs an update`);
	}
}

type Item = Record<string, unknown>;

type Change = { collection: string; key: string } & (
	| { action: 'upsert'; item: Item }
	| { action: 'delete'; item: null }
);

/** `data` of `GET /local-first/:target/changes` */
type ChangesPage = {
	schema_hash: string;
	permissions_hash: string;
	changes: Change[];
	next: number;
	more: boolean;
};

/**
 * Convert an item from the API into the values of its local row: one per projected field,
 * `NULL` for a missing one. Anything outside the projection is dropped.
 */
export function toRow(collection: LocalCollection, item: Item): Item {
	return Object.fromEntries(
		collection.fields.map(({ field, type }) => {
			const value = item[field] ?? null;

			if (value === null) return [field, null];
			if (type === 'boolean') return [field, value ? 1 : 0];

			const isJson = type === 'json' || type === 'csv' || type.startsWith('geometry');

			return [field, isJson ? JSON.stringify(value) : value];
		}),
	);
}

/**
 * Pull the rows of a target into a local database.
 * See LOCAL_FIRST_SYNC.md, "Initial sync" and "Client".
 */
export function createSync(options: SyncOptions): { pull(): Promise<PullReport> } {
	const { db, schema, target = schema.target, pageSize = 500 } = options;
	const request = options.fetch ?? fetch;
	const baseUrl = options.url.replace(/\/+$/, '');
	const collections = new Map(schema.collections.map((entry) => [entry.collection, entry]));
	let previous: Promise<unknown> = Promise.resolve();

	async function get<T>(path: string, query: Record<string, string>): Promise<T> {
		const token = await options.token();
		const search = new URLSearchParams(query).toString();

		const response = await request(`${baseUrl}${path}${search && `?${search}`}`, {
			headers: token === null ? {} : { Authorization: `Bearer ${token}` },
		});

		if (!response.ok) {
			const error = new Error(`GET ${path} failed with status ${response.status}`);
			throw Object.assign(error, { status: response.status });
		}

		return ((await response.json()) as { data: T }).data;
	}

	/**
	 * One request to the change feed, from `since` or for the head `seq` without it. Resolves
	 * to `null` when the user's permissions changed, after deleting every cursor.
	 */
	async function getChanges(localHash: string, since?: number): Promise<ChangesPage | null> {
		const page = await get<ChangesPage>(
			`/local-first/${encodeURIComponent(target)}/changes`,
			since === undefined ? {} : { since: String(since), limit: String(pageSize) },
		);

		if (page.schema_hash !== localHash) throw new SchemaMismatchError(localHash, page.schema_hash);

		const stored = await readMeta(db, 'permissions_hash');
		const permissionsChanged = stored !== null && stored !== page.permissions_hash;

		await transaction(db, async () => {
			if (permissionsChanged) await db.exec(`DELETE FROM "_meta" WHERE key LIKE 'cursor:%'`);

			// Not `schema_hash`: that one belongs to `migrate` and says which tables exist.
			await writeMeta(db, 'server_schema_hash', page.schema_hash);
			await writeMeta(db, 'permissions_hash', page.permissions_hash);
		});

		return permissionsChanged ? null : page;
	}

	async function upsert(collection: LocalCollection, item: Item): Promise<void> {
		const row = toRow(collection, item);
		const columns = collection.fields.map(({ field }) => quoteIdentifier(field));
		const primary = quoteIdentifier(collection.primary);
		const updates = columns.filter((column) => column !== primary).map((column) => `${column} = excluded.${column}`);

		await db.exec(
			`INSERT INTO ${quoteIdentifier(collection.collection)} (${columns.join(', ')}) ` +
				`VALUES (${columns.map(() => '?').join(', ')}) ` +
				`ON CONFLICT (${primary}) DO ${updates.length > 0 ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`,
			collection.fields.map(({ field }) => row[field]),
		);
	}

	async function remove({ collection, primary }: LocalCollection, key: string): Promise<void> {
		await db.exec(`DELETE FROM ${quoteIdentifier(collection)} WHERE ${quoteIdentifier(primary)} = ?`, [key]);
	}

	/**
	 * Read every row of a collection through the items API, keyset-paged on the primary key,
	 * then remove the local rows that weren't served and store `head` as the cursor.
	 */
	async function initialSync(collection: LocalCollection, head: number): Promise<void> {
		const { primary } = collection;
		const served = new Set<string>();
		let after: Record<string, string> = {};

		for (;;) {
			const data = await get<Item | Item[]>(`/items/${encodeURIComponent(collection.collection)}`, {
				fields: '*',
				sort: primary,
				limit: String(pageSize),
				...after,
			});

			// A singleton is served as one object, with a `null` key while it has no row.
			const items = [data].flat().filter((item) => item[primary] !== null);

			await transaction(db, async () => {
				for (const item of items) {
					await upsert(collection, item);
					served.add(String(item[primary]));
				}
			});

			if (items.length < pageSize) break;

			after = { [`filter[${primary}][_gt]`]: String(items.at(-1)![primary]) };
		}

		await transaction(db, async () => {
			// A resync keeps old rows. One that wasn't served was deleted or is now hidden from
			// this user, and the change feed after `head` won't mention it.
			const local = await db.all<{ key: string }>(
				`SELECT CAST(${quoteIdentifier(primary)} AS TEXT) AS key FROM ${quoteIdentifier(collection.collection)}`,
			);

			for (const { key } of local) {
				if (!served.has(key)) await remove(collection, key);
			}

			await writeMeta(db, cursorKey(collection.collection), String(head));
		});
	}

	/** Apply one page of changes and advance the cursors, in one transaction. */
	async function applyPage(page: ChangesPage, report: PullReport): Promise<void> {
		await transaction(db, async () => {
			for (const change of page.changes) {
				const collection = collections.get(change.collection);

				if (!collection) continue;

				if (change.action === 'delete') {
					await remove(collection, change.key);
					report.deletes++;
				} else {
					await upsert(collection, change.item);
				}

				report.changes++;
			}

			for (const name of collections.keys()) {
				await db.exec('UPDATE "_meta" SET value = ? WHERE key = ? AND CAST(value AS INTEGER) < ?', [
					String(page.next),
					cursorKey(name),
					page.next,
				]);
			}
		});
	}

	async function run(): Promise<PullReport> {
		const report: PullReport = { initial: [], changes: 0, deletes: 0, resynced: false };

		if (collections.size === 0) return report;

		const localHash = await hashSchema(schema);
		const missing: LocalCollection[] = [];

		for (const collection of collections.values()) {
			if ((await readMeta(db, cursorKey(collection.collection))) === null) missing.push(collection);
		}

		if (missing.length > 0) {
			// Read the head before the rows: a write that lands while paging comes after it.
			const head = await getChanges(localHash);

			if (!head) return { ...report, resynced: true };

			for (const collection of missing) {
				await initialSync(collection, head.next);
				report.initial.push(collection.collection);
			}
		}

		const cursors: number[] = [];

		for (const name of collections.keys()) {
			cursors.push(Number(await readMeta(db, cursorKey(name))));
		}

		let since = Math.min(...cursors);

		for (;;) {
			const page = await getChanges(localHash, since);

			if (!page) return { ...report, resynced: true };

			await applyPage(page, report);

			if (!page.more) return report;

			since = page.next;
		}
	}

	return {
		pull() {
			// One at a time: overlapping pulls would nest transactions on the one connection.
			const next = previous.then(run, run);
			previous = next;
			return next;
		},
	};
}
