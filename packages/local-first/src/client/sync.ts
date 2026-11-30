import { quoteIdentifier } from '../emit-sqlite.js';
import { hashSchema } from '../hash.js';
import type { LocalCollection, LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { cursorKey, readMeta, transaction, writeMeta } from './meta.js';
import { createOutbox, type Outbox, pendingKeys } from './outbox.js';
import { type Item, remove, upsert } from './rows.js';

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
	/**
	 * The server's schema for the target differs from the one this app was built with. Syncing
	 * goes on for the fields both have; a new build picks up the rest.
	 */
	schemaChanged: boolean;
};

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

/** `data` of `GET /local-first/:target/rows/:collection` */
type RowsPage = {
	items: Item[];
	/** An opaque cursor, to send back as `after` */
	next: string | null;
	more: boolean;
};

export type Sync = Outbox & { pull(): Promise<PullReport> };

/**
 * Pull the rows of a target into a local database, and push local writes back.
 * See LOCAL_FIRST_SYNC.md, "Initial sync" and "Client".
 */
export function createSync(options: SyncOptions): Sync {
	const { db, schema, target = schema.target, pageSize = 500 } = options;
	const request = options.fetch ?? fetch;
	const baseUrl = options.url.replace(/\/+$/, '');
	const collections = new Map(schema.collections.map((entry) => [entry.collection, entry]));
	let previous: Promise<unknown> = Promise.resolve();

	/** A request under the current token, with `body` sent as JSON. */
	async function send(method: string, path: string, body?: unknown): Promise<Response> {
		const token = await options.token();
		const headers: Record<string, string> = token === null ? {} : { Authorization: `Bearer ${token}` };

		if (body !== undefined) headers['Content-Type'] = 'application/json';

		return request(`${baseUrl}${path}`, {
			method,
			headers,
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	const outbox = createOutbox({ db, collections, send });

	/** Run after every earlier pull and push has finished. */
	function enqueue<T>(run: () => Promise<T>): Promise<T> {
		const next = previous.then(run, run);
		previous = next;
		return next;
	}

	async function get<T>(path: string, query: Record<string, string>): Promise<T> {
		const search = new URLSearchParams(query).toString();
		const response = await send('GET', `${path}${search && `?${search}`}`);

		if (!response.ok) {
			const error = new Error(`GET ${path} failed with status ${response.status}`);
			throw Object.assign(error, { status: response.status });
		}

		return ((await response.json()) as { data: T }).data;
	}

	const targetPath = `/local-first/${encodeURIComponent(target)}`;

	/**
	 * One request to the change feed, from `since` or for the head `seq` without it. Resolves
	 * to `null` when the user's permissions changed, after deleting every cursor.
	 *
	 * A server schema that differs from ours doesn't stop the pull: rows are stored through the
	 * local projection, so a collection or field we don't know is skipped, and a field the server
	 * dropped stays `NULL`. The server only ever sends what this user may read.
	 */
	async function getChanges(localHash: string, report: PullReport, since?: number): Promise<ChangesPage | null> {
		const page = await get<ChangesPage>(
			`${targetPath}/changes`,
			since === undefined ? {} : { since: String(since), limit: String(pageSize) },
		);

		if (page.schema_hash !== localHash) report.schemaChanged = true;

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

	/**
	 * Read every row of a collection through the rows endpoint, following its cursor,
	 * then remove the local rows that weren't served and store `head` as the cursor.
	 */
	async function initialSync(collection: LocalCollection, head: number): Promise<void> {
		const { primary } = collection;
		const path = `${targetPath}/rows/${encodeURIComponent(collection.collection)}`;
		const served = new Set<string>();
		let after: RowsPage['next'] = null;

		for (;;) {
			const page: RowsPage = await get<RowsPage>(path, {
				limit: String(pageSize),
				...(after === null ? {} : { after }),
			});

			await transaction(db, async () => {
				const pending = await pendingKeys(db, collection.collection);

				for (const item of page.items) {
					const key = String(item[primary]);

					if (!pending.has(key)) await upsert(db, collection, item);
					served.add(key);
				}
			});

			// A page can be short, or empty, because of rows hidden from this user
			if (!page.more) break;

			after = page.next;
		}

		await transaction(db, async () => {
			// A resync keeps old rows. One that wasn't served was deleted or is now hidden from
			// this user, and the change feed after `head` won't mention it.
			const local = await db.all<{ key: string }>(
				`SELECT CAST(${quoteIdentifier(primary)} AS TEXT) AS key FROM ${quoteIdentifier(collection.collection)}`,
			);

			const pending = await pendingKeys(db, collection.collection);

			for (const { key } of local) {
				if (!served.has(key) && !pending.has(key)) await remove(db, collection, key);
			}

			await writeMeta(db, cursorKey(collection.collection), String(head));
		});
	}

	/** Apply one page of changes and advance the cursors, in one transaction. */
	async function applyPage(page: ChangesPage, report: PullReport): Promise<void> {
		await transaction(db, async () => {
			const pending = new Map<string, Set<string>>();

			for (const name of collections.keys()) {
				pending.set(name, await pendingKeys(db, name));
			}

			for (const change of page.changes) {
				const collection = collections.get(change.collection);

				// A local edit stays until it is pushed, which brings the server's version back.
				if (!collection || pending.get(change.collection)!.has(change.key)) continue;

				if (change.action === 'delete') {
					await remove(db, collection, change.key);
					report.deletes++;
				} else {
					await upsert(db, collection, change.item);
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
		const report: PullReport = { initial: [], changes: 0, deletes: 0, resynced: false, schemaChanged: false };

		if (collections.size === 0) return report;

		const localHash = await hashSchema(schema);
		const missing: LocalCollection[] = [];

		for (const collection of collections.values()) {
			if ((await readMeta(db, cursorKey(collection.collection))) === null) missing.push(collection);
		}

		if (missing.length > 0) {
			// Read the head before the rows: a write that lands while paging comes after it.
			const head = await getChanges(localHash, report);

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
			const page = await getChanges(localHash, report, since);

			if (!page) return { ...report, resynced: true };

			await applyPage(page, report);

			if (!page.more) return report;

			since = page.next;
		}
	}

	return {
		...outbox,
		// One at a time with `push`: a page read before a write was pushed must not be applied after it.
		pull: () => enqueue(run),
		push: () => enqueue(outbox.push),
	};
}
