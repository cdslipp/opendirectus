import type { SqlDriver } from './driver.js';

/** The last transaction started on each database */
const queues = new WeakMap<SqlDriver, Promise<unknown>>();

/**
 * Run `run` between `BEGIN` and `COMMIT`, rolling back when it throws. Transactions on one
 * database run one after the other, so `run` must not start another.
 */
export function transaction(db: SqlDriver, run: () => Promise<void>): Promise<void> {
	const attempt = () => commit(db, run);
	const next = (queues.get(db) ?? Promise.resolve()).then(attempt, attempt);
	queues.set(db, next);
	return next;
}

async function commit(db: SqlDriver, run: () => Promise<void>): Promise<void> {
	await db.exec('BEGIN');

	try {
		await run();
		await db.exec('COMMIT');
	} catch (error) {
		// SQLite rolls back by itself after some errors; don't let that hide the first one.
		await db.exec('ROLLBACK').catch(() => undefined);
		throw error;
	}
}

/** A value from the `_meta` table, which `migrate` creates. */
export async function readMeta(db: SqlDriver, key: string): Promise<string | null> {
	const rows = await db.all<{ value: string }>('SELECT value FROM "_meta" WHERE key = ?', [key]);

	return rows[0]?.value ?? null;
}

export async function writeMeta(db: SqlDriver, key: string, value: string): Promise<void> {
	await db.exec('INSERT OR REPLACE INTO "_meta" (key, value) VALUES (?, ?)', [key, value]);
}

/** The `_meta` key that holds a collection's sync cursor. */
export function cursorKey(collection: string): string {
	return `cursor:${collection}`;
}
