import { emitColumn, emitCreateTable, quoteIdentifier } from '../emit-sqlite.js';
import type { LocalCollection, LocalSchema } from '../types.js';
import type { SqlDriver } from './driver.js';
import { type MigrationStep, planMigration } from './plan.js';

export type MigrationReport = {
	/** `false` when the database already had this hash */
	changed: boolean;
	steps: MigrationStep[];
	/** Collections that were created or changed: their cursor was reset, so they need an initial sync */
	resync: string[];
};

/**
 * Bring a local database up to `schema`, in one transaction. The applied schema, its hash
 * and the sync cursors live in the `_meta` table. No other `_` table is ever touched.
 * See LOCAL_FIRST_SCHEMA.md, "Client: applying a schema".
 */
export async function migrate(db: SqlDriver, schema: LocalSchema, hash: string): Promise<MigrationReport> {
	await db.exec('CREATE TABLE IF NOT EXISTS "_meta" (key TEXT PRIMARY KEY, value TEXT)');

	if ((await readMeta(db, 'schema_hash')) === hash) return { changed: false, steps: [], resync: [] };

	const applied = await readMeta(db, 'schema');
	const steps = planMigration(applied === null ? null : (JSON.parse(applied) as LocalSchema), schema);

	await transaction(db, async () => {
		// Drops go first: SQLite ignores case in table names, so after a case-only rename
		// a later drop would remove the table that was just created.
		const drops = steps.filter((step) => step.kind === 'drop_table');
		const others = steps.filter((step) => step.kind !== 'drop_table');

		for (const step of [...drops, ...others]) {
			await applyStep(db, schema, step);
		}

		await writeMeta(db, 'schema', JSON.stringify(schema));
		await writeMeta(db, 'schema_hash', hash);
	});

	// A collection has one step per added column, so name each only once.
	const resync = new Set(steps.filter((step) => step.kind !== 'drop_table').map((step) => step.collection));

	return { changed: true, steps, resync: [...resync] };
}

async function applyStep(db: SqlDriver, schema: LocalSchema, step: MigrationStep): Promise<void> {
	// The schema may come from another node, so don't rely on it to leave reserved tables alone.
	if (step.collection.startsWith('_')) {
		throw new Error(`Collection "${step.collection}" is invalid: table names starting with "_" are reserved`);
	}

	// After any step the local rows no longer match the server's, so the cursor no longer holds.
	await db.exec('DELETE FROM "_meta" WHERE key = ?', [`cursor:${step.collection}`]);

	const table = quoteIdentifier(step.collection);

	if (step.kind === 'add_column') {
		const field = findCollection(schema, step.collection).fields.find((entry) => entry.field === step.field)!;
		await db.exec(`ALTER TABLE ${table} ADD COLUMN ${emitColumn(field)}`);
		return;
	}

	if (step.kind !== 'create_table') {
		await db.exec(`DROP TABLE IF EXISTS ${table}`);
	}

	if (step.kind !== 'drop_table') {
		await db.exec(emitCreateTable(findCollection(schema, step.collection)));
	}
}

/** Only for collections the plan took from `schema`, so the lookup always succeeds. */
function findCollection(schema: LocalSchema, name: string): LocalCollection {
	return schema.collections.find((entry) => entry.collection === name)!;
}

async function transaction(db: SqlDriver, run: () => Promise<void>): Promise<void> {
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

async function readMeta(db: SqlDriver, key: string): Promise<string | null> {
	const rows = await db.all<{ value: string }>('SELECT value FROM "_meta" WHERE key = ?', [key]);

	return rows[0]?.value ?? null;
}

async function writeMeta(db: SqlDriver, key: string, value: string): Promise<void> {
	await db.exec('INSERT OR REPLACE INTO "_meta" (key, value) VALUES (?, ?)', [key, value]);
}
