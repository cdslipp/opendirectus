import { quoteIdentifier } from '../emit-sqlite.js';
import type { LocalCollection } from '../types.js';
import type { SqlDriver } from './driver.js';

export type Item = Record<string, unknown>;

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
 * Insert a row, or update the one with its primary key. Only the columns in `row` are
 * written, so a new row gets the table's default for any other.
 */
export async function upsertRow(db: SqlDriver, collection: LocalCollection, row: Item): Promise<void> {
	const fields = Object.keys(row);
	const columns = fields.map(quoteIdentifier);
	const primary = quoteIdentifier(collection.primary);
	const updates = columns.filter((column) => column !== primary).map((column) => `${column} = excluded.${column}`);

	await db.exec(
		`INSERT INTO ${quoteIdentifier(collection.collection)} (${columns.join(', ')}) ` +
			`VALUES (${columns.map(() => '?').join(', ')}) ` +
			`ON CONFLICT (${primary}) DO ${updates.length > 0 ? `UPDATE SET ${updates.join(', ')}` : 'NOTHING'}`,
		fields.map((field) => row[field]),
	);
}

/** Store an item from the API as a whole row. */
export async function upsert(db: SqlDriver, collection: LocalCollection, item: Item): Promise<void> {
	await upsertRow(db, collection, toRow(collection, item));
}

export async function remove(db: SqlDriver, { collection, primary }: LocalCollection, key: string): Promise<void> {
	await db.exec(`DELETE FROM ${quoteIdentifier(collection)} WHERE ${quoteIdentifier(primary)} = ?`, [key]);
}
