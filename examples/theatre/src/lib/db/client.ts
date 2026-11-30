import { createSync, type LocalSchema, migrate, type SqlDriver, type Sync } from '@directus/local-first';
import generated from './generated/schema.json';
import type { Ready, Request, Response, Storage } from './protocol';
import { PUBLIC_DIRECTUS_URL } from '$env/static/public';
import { accessToken } from '$lib/auth';

export type Database = { db: SqlDriver; sync: Sync; storage: Storage };

/** A `SqlDriver` that runs every statement in the SQLite worker, in the order it was sent. */
function connect(worker: Worker): { db: SqlDriver; ready: Promise<Storage> } {
	const waiting = new Map<
		number,
		{ resolve: (rows: Record<string, unknown>[]) => void; reject: (error: Error) => void }
	>();

	let nextId = 0;
	let markReady: (storage: Storage) => void;
	const ready = new Promise<Storage>((resolve) => (markReady = resolve));

	worker.onmessage = (event: MessageEvent<Response | Ready>) => {
		const message = event.data;

		if ('ready' in message) return markReady(message.ready);

		const request = waiting.get(message.id);
		waiting.delete(message.id);

		if ('error' in message) request?.reject(new Error(message.error));
		else request?.resolve(message.rows);
	};

	function send(kind: Request['kind'], sql: string, params: unknown[] = []) {
		const id = nextId++;

		return new Promise<Record<string, unknown>[]>((resolve, reject) => {
			waiting.set(id, { resolve, reject });
			worker.postMessage({ id, kind, sql, params } satisfies Request);
		});
	}

	const db: SqlDriver = {
		async exec(sql, params) {
			await send('exec', sql, params);
		},
		async all<T>(sql: string, params?: unknown[]) {
			return (await send('all', sql, params)) as T[];
		},
	};

	return { db, ready };
}

/**
 * Open the local database, bring it up to the generated schema, and set up sync against
 * Directus under the signed-in user's token (or as a guest).
 */
export async function openDatabase(): Promise<Database> {
	const worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
	const { db, ready } = connect(worker);
	const schema = generated.schema as LocalSchema;

	// One tab migrates at a time.
	await navigator.locks.request('theatre-migrate', () => migrate(db, schema, generated.schema_hash));

	const sync = createSync({ db, schema, url: PUBLIC_DIRECTUS_URL, token: accessToken });

	return { db, sync, storage: await ready };
}
