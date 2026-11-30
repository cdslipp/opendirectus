import type { FailedWrite, SqlDriver, Sync, WriteAction } from '@directus/local-first';
import * as auth from '$lib/auth';
import { openDatabase } from '$lib/db/client';
import type { Storage } from '$lib/db/protocol';
import { pendingWrites } from '$lib/db/queries';

const INTERVAL_MS = 30_000;

/**
 * The app's one local database and its sync with Directus. Pulls on start, on focus, when the
 * browser comes back online and every 30 seconds; pushes before every pull and after every write.
 * `version` goes up whenever local rows may have changed, so pages re-query.
 */
class SyncStore {
	db: SqlDriver | null = $state.raw(null);
	storage: Storage | null = $state.raw(null);
	session = $state.raw(auth.readSession());
	syncing = $state(false);
	online = $state(true);
	lastSynced: Date | null = $state.raw(null);
	error: string | null = $state(null);
	pending = $state(0);
	failed: FailedWrite[] = $state.raw([]);
	/** Directus has a newer schema than this build: syncing goes on, new fields wait for a rebuild. */
	schemaChanged = $state(false);
	version = $state(0);

	#sync: Sync | null = null;
	#again = false;

	/** Open the database and start syncing. Returns a function that stops it. */
	start(): () => void {
		this.online = navigator.onLine;

		openDatabase()
			.then(({ db, sync, storage }) => {
				this.db = db;
				this.storage = storage;
				this.#sync = sync;
				this.version++;
				return this.refresh();
			})
			.then(() => this.syncNow())
			.catch((error) => (this.error = message(error)));

		const now = () => this.syncNow();

		const online = () => {
			this.online = navigator.onLine;
			if (this.online) now();
		};

		const timer = setInterval(now, INTERVAL_MS);
		window.addEventListener('focus', now);
		window.addEventListener('online', online);
		window.addEventListener('offline', online);

		return () => {
			clearInterval(timer);
			window.removeEventListener('focus', now);
			window.removeEventListener('online', online);
			window.removeEventListener('offline', online);
		};
	}

	/** Push queued writes, then pull. A call while one is running runs once more after it. */
	async syncNow(): Promise<void> {
		const sync = this.#sync;

		if (!sync) return;

		if (this.syncing) {
			this.#again = true;
			return;
		}

		this.syncing = true;

		try {
			do {
				this.#again = false;
				await sync.push();

				// After a permissions change the cursors are gone: pull again for the resync.
				let report = await sync.pull();
				while (report.resynced) report = await sync.pull();

				this.schemaChanged = report.schemaChanged;

				this.lastSynced = new Date();
				this.online = true;
				this.error = null;
			} while (this.#again);
		} catch (error) {
			// fetch rejects with a TypeError when the server can't be reached.
			if (error instanceof TypeError) this.online = false;
			else this.error = message(error);
		} finally {
			this.syncing = false;
			this.session = auth.readSession();
			await this.refresh();
		}
	}

	/** Change a row locally at once, queue it, and push it. */
	async write(collection: string, action: WriteAction, key: string, values?: Record<string, unknown>) {
		if (!this.#sync) throw new Error('The local database is not open yet');

		await this.#sync.write(collection, action, key, values);
		await this.refresh();
		this.syncNow();
	}

	/** Drop a failed write; the row already holds the server's version. */
	async discard(id: number): Promise<void> {
		await this.#sync?.discard(id);
		await this.refresh();
	}

	async signIn(email: string, password: string): Promise<void> {
		this.session = await auth.signIn(email, password);
		await this.syncNow();
	}

	async signOut(): Promise<void> {
		auth.signOut();
		this.session = null;
		await this.syncNow();
	}

	/** Re-read the outbox counts and tell pages to re-query. */
	async refresh(): Promise<void> {
		if (!this.db || !this.#sync) return;

		this.pending = await pendingWrites(this.db);
		this.failed = await this.#sync.failed();
		this.version++;
	}
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export const sync = new SyncStore();

/**
 * Run a read against the local database, and run it again whenever the rows may have changed
 * or anything `run` reads before its first `await` (such as a route param) changes.
 */
export function live<T>(run: (db: SqlDriver) => Promise<T>): { readonly current: T | undefined } {
	let current: T | undefined = $state.raw(undefined);

	$effect(() => {
		const db = sync.db;
		void sync.version;

		if (!db) return;

		let stale = false;

		run(db).then((rows) => {
			if (!stale) current = rows;
		});

		return () => (stale = true);
	});

	return {
		get current() {
			return current;
		},
	};
}
