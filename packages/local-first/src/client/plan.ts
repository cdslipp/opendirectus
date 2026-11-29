import { canonicalJson } from '../hash.js';
import type { LocalCollection, LocalField, LocalSchema } from '../types.js';

export type MigrationStep =
	| { kind: 'create_table'; collection: string }
	| { kind: 'add_column'; collection: string; field: string }
	| { kind: 'recreate_table'; collection: string; reason: string }
	| { kind: 'drop_table'; collection: string };

/** The parts of a field that shape its column. A change to any of them recreates the table. */
const COLUMN_PROPERTIES = ['type', 'nullable', 'primary', 'default', 'references'] as const;

/**
 * The steps that turn the tables of `from` into the tables of `to`, ordered by collection
 * name. `from` is `null` for an empty database.
 * See LOCAL_FIRST_SCHEMA.md, "Migrating a local database".
 */
export function planMigration(from: LocalSchema | null, to: LocalSchema): MigrationStep[] {
	const before = new Map(from?.collections.map((entry) => [entry.collection, entry]));
	const after = new Map(to.collections.map((entry) => [entry.collection, entry]));
	const names = [...new Set([...before.keys(), ...after.keys()])].sort();

	return names.flatMap((name) => planTable(name, before.get(name), after.get(name)));
}

function planTable(
	collection: string,
	before: LocalCollection | undefined,
	after: LocalCollection | undefined,
): MigrationStep[] {
	if (!after) return [{ kind: 'drop_table', collection }];
	if (!before) return [{ kind: 'create_table', collection }];

	const oldFields = new Map(before.fields.map((field) => [field.field, field]));
	const newNames = new Set(after.fields.map((field) => field.field));
	const added: MigrationStep[] = [];
	const reasons: string[] = [];

	if (before.primary !== after.primary) {
		reasons.push(`primary key changed from "${before.primary}" to "${after.primary}"`);
	}

	for (const name of oldFields.keys()) {
		if (!newNames.has(name)) reasons.push(`field "${name}" was removed`);
	}

	for (const field of after.fields) {
		const old = oldFields.get(field.field);

		if (old) {
			const changed = changedProperties(old, field);

			if (changed.length > 0) reasons.push(`field "${field.field}" changed ${changed.join(', ')}`);
		} else if (canAddColumn(field)) {
			added.push({ kind: 'add_column', collection, field: field.field });
		} else {
			reasons.push(`new field "${field.field}" cannot be added to an existing table`);
		}
	}

	if (reasons.length > 0) return [{ kind: 'recreate_table', collection, reason: reasons.join('; ') }];

	return added;
}

function changedProperties(before: LocalField, after: LocalField): string[] {
	return COLUMN_PROPERTIES.filter((property) => canonicalJson(before[property]) !== canonicalJson(after[property]));
}

/** SQLite cannot add a primary key column, or a `NOT NULL` column without a default. */
function canAddColumn(field: LocalField): boolean {
	return !field.primary && (field.nullable || field.default !== null);
}
