import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { SqlDriver } from '../client/driver.js';

/** A fresh in-memory database, set up the way clients run SQLite: `foreign_keys` off. */
export function createMemoryDriver(): SqlDriver {
	const database = new DatabaseSync(':memory:', { enableForeignKeyConstraints: false });

	return {
		async exec(sql, params = []) {
			database.prepare(sql).run(...(params as SQLInputValue[]));
		},
		async all<T>(sql: string, params: unknown[] = []) {
			return database.prepare(sql).all(...(params as SQLInputValue[])) as T[];
		},
	};
}
