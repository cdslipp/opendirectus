/**
 * The minimal surface a local SQLite database has to offer. sqlite-wasm in the browser,
 * Tauri's SQL plugin and `node:sqlite` can each be wrapped in it.
 *
 * Every call must run on the same connection, so that `BEGIN` ... `COMMIT` covers the
 * statements in between. `migrate` turns `foreign_keys` off on it, so call `migrate` first.
 */
export interface SqlDriver {
	/** Run one statement and discard any rows. `params` fill the `?` placeholders in order. */
	exec(sql: string, params?: unknown[]): Promise<void>;

	/** Run one statement and return its rows, keyed by column name. */
	all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}
