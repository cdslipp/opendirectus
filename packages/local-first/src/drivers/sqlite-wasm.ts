import type { SqlDriver } from '../client/driver.js';

/** The values SQLite can bind and return, as the sqlite-wasm API types them. */
export type SqliteWasmValue = string | number | bigint | null | Uint8Array | Int8Array | ArrayBuffer;

/**
 * The minimal part of the sqlite-wasm `oo1.DB` API this adapter uses, typed structurally so that
 * any database with this shape fits: `sqlite3.oo1.DB` and `sqlite3.oo1.OpfsDb` both do, and the
 * package takes no dependency on `@sqlite.org/sqlite-wasm`.
 */
export interface SqliteWasmDatabase {
	exec(options: {
		sql: string;
		bind?: readonly SqliteWasmValue[];
		returnValue: 'resultRows';
		rowMode: 'object';
	}): Record<string, SqliteWasmValue>[];
}

/** Wrap a sqlite-wasm database, as opened with `sqlite3.oo1.DB` or `sqlite3.oo1.OpfsDb`, as a `SqlDriver`. */
export function fromSqliteWasm(db: SqliteWasmDatabase): SqlDriver {
	return {
		async exec(sql, params = []) {
			db.exec({ sql, bind: params as SqliteWasmValue[], returnValue: 'resultRows', rowMode: 'object' });
		},
		async all<T>(sql: string, params: unknown[] = []) {
			return db.exec({ sql, bind: params as SqliteWasmValue[], returnValue: 'resultRows', rowMode: 'object' }) as T[];
		},
	};
}
