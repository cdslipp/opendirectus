/// <reference lib="webworker" />
import { fromSqliteWasm } from '@directus/local-first/sqlite-wasm';
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import type { Ready, Request, Response, Storage } from './protocol';

const FILENAME = '/theatre.sqlite3';

/** Tries at opening the pool, a little apart: on a reload, the old page's worker may still hold it. */
const ATTEMPTS = 5;
const RETRY_MS = 200;

type Sqlite3 = Awaited<ReturnType<typeof sqlite3InitModule>>;

const POOL_OPTIONS = {
	name: 'theatre',
	// By default a failed install deletes the pool, and the database with it.
	preserveOnInitFailure: true,
	// A failed install is cached; this lets the next attempt try again. The runtime reads it,
	// sqlite-wasm's types leave it out, so it's passed through this object.
	forceReinitIfPreviouslyFailed: true,
};

async function installPool(sqlite3: Sqlite3) {
	for (let attempt = 1; ; attempt++) {
		try {
			return await sqlite3.installOpfsSAHPoolVfs(POOL_OPTIONS);
		} catch (error) {
			if (attempt === ATTEMPTS) throw error;
			await new Promise((resolve) => setTimeout(resolve, RETRY_MS * attempt));
		}
	}
}

/**
 * Open the database in OPFS through the SAH pool VFS, which needs no cross-origin isolation.
 * Without OPFS, or while another tab holds the pool, fall back to an in-memory database.
 */
async function open() {
	const sqlite3 = await sqlite3InitModule();

	try {
		const pool = await installPool(sqlite3);
		const storage: Storage = { kind: 'opfs' };
		return { db: fromSqliteWasm(new pool.OpfsSAHPoolDb(FILENAME)), storage };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const storage: Storage = { kind: 'memory', reason };
		return { db: fromSqliteWasm(new sqlite3.oo1.DB(':memory:', 'c')), storage };
	}
}

const opened = open();

opened.then(({ storage }) => postMessage({ ready: storage } satisfies Ready));

// Messages are answered in the order they arrive, so BEGIN ... COMMIT from the main thread stays intact.
let queue: Promise<unknown> = Promise.resolve();

onmessage = (event: MessageEvent<Request>) => {
	const { id, kind, sql, params } = event.data;

	queue = queue.then(async () => {
		let response: Response;

		try {
			const { db } = await opened;

			if (kind === 'exec') {
				await db.exec(sql, params);
				response = { id, rows: [] };
			} else {
				response = { id, rows: await db.all(sql, params) };
			}
		} catch (error) {
			response = { id, error: error instanceof Error ? error.message : String(error) };
		}

		postMessage(response);
	});
};
