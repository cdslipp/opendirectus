import type { Snapshot, SnapshotField } from '@directus/types';
import type { LocalCollection, LocalField, LocalSchema, ProjectionIssue, ProjectionResult } from './types.js';

export const TARGET_PATTERN: RegExp = /^[a-z][a-z0-9_-]{0,31}$/;

/** Column defaults that are SQL keywords rather than literal values. */
const KEYWORD_DEFAULTS = new Set([
	'AUTO_INCREMENT',
	'CURRENT_DATE',
	'CURRENT_TIME',
	'CURRENT_TIMESTAMP',
	'LOCALTIME',
	'LOCALTIMESTAMP',
]);

/** A default that calls a database function, such as `now()` or `gen_random_uuid()`. */
const FUNCTION_DEFAULT = /^[a-z_][\w.]*\(.*\)$/is;

/**
 * Turn a Directus schema snapshot into one target's local schema.
 * See LOCAL_FIRST_SCHEMA.md, "The projection", for the rules.
 */
export function projectSchema(snapshot: Snapshot, target: string): ProjectionResult {
	if (!TARGET_PATTERN.test(target)) {
		throw new Error(`Invalid target "${target}": it must match ${TARGET_PATTERN}`);
	}

	const issues: ProjectionIssue[] = [];
	const fieldsByCollection = groupFieldsByCollection(snapshot.fields);
	const included = selectCollections(fieldsByCollection, target, issues);

	const collections = [...included].map(([collection, primaryKey]) =>
		projectCollection(snapshot, target, fieldsByCollection.get(collection) ?? [], primaryKey, included, issues),
	);

	const schema: LocalSchema = { version: 1, target, collections };

	return { schema, issues };
}

/**
 * Rules 1, 2 and 4: the collections in the target, sorted by name, each with its primary key.
 */
function selectCollections(
	fieldsByCollection: Map<string, SnapshotField[]>,
	target: string,
	issues: ProjectionIssue[],
): Map<string, SnapshotField> {
	const included = new Map<string, SnapshotField>();

	for (const collection of [...fieldsByCollection.keys()].sort(compareNames)) {
		const fields = fieldsByCollection.get(collection) ?? [];

		// An invalid target name never matches any target, so it is reported regardless of which
		// target is being projected, once per field per name.
		for (const field of fields) {
			const reported = new Set<string>();

			for (const name of readSyncTargets(field)) {
				if (TARGET_PATTERN.test(name) || reported.has(name)) continue;

				reported.add(name);

				issues.push(
					warning(
						collection,
						field.field,
						`Invalid sync target "${name}": target names must match ${TARGET_PATTERN}, so it never matches any target`,
					),
				);
			}
		}

		const flagged = fields.filter((field) => isSyncedTo(field, target));

		if (flagged.length === 0) continue;

		if (collection.startsWith('directus_')) {
			for (const field of flagged) {
				issues.push(error(collection, field.field, 'System collections are never synced'));
			}

			continue;
		}

		const primaryKey = fields.find(isPrimaryKey);

		if (!primaryKey) {
			issues.push(error(collection, undefined, 'Collection has no primary key, so it cannot be synced'));
			continue;
		}

		included.set(collection, primaryKey);
	}

	return included;
}

/**
 * Rules 2 to 7 for one included collection.
 */
function projectCollection(
	snapshot: Snapshot,
	target: string,
	fields: SnapshotField[],
	primaryKey: SnapshotField,
	included: Map<string, SnapshotField>,
	issues: ProjectionIssue[],
): LocalCollection {
	const collection = primaryKey.collection;
	const localFields: LocalField[] = [];

	for (const field of sortFields(fields, primaryKey)) {
		const isPrimary = field === primaryKey;

		if (!isPrimary && !isSyncedTo(field, target)) continue;

		if (field.type === 'alias' || field.type === 'unknown') {
			issues.push(warning(collection, field.field, `Field of type "${field.type}" has no column and is skipped`));
			continue;
		}

		if (field.type === 'hash') {
			issues.push(error(collection, field.field, 'Hash fields are never synced'));
			continue;
		}

		const related = relatedCollection(snapshot, field);
		const references = related === null ? null : referenceTo(related, included);

		if (related !== null && references === null) {
			issues.push(
				warning(
					collection,
					field.field,
					`Related collection "${related}" is not in target "${target}", so the column has no reference`,
				),
			);
		}

		localFields.push(toLocalField(field, isPrimary, references));
	}

	return {
		collection,
		primary: primaryKey.field,
		singleton: isSingleton(snapshot, collection),
		fields: localFields,
	};
}

/**
 * Read `meta.sync` defensively: the field may not exist on older snapshots or older
 * versions of `FieldMeta`, and a raw CSV string is accepted too.
 */
export function readSyncTargets(field: SnapshotField): string[] {
	const sync = (field.meta as { sync?: unknown } | null)?.sync;

	if (typeof sync === 'string') return sync.split(',').map((target) => target.trim());
	if (Array.isArray(sync)) return sync.filter((target): target is string => typeof target === 'string');

	return [];
}

function isSyncedTo(field: SnapshotField, target: string): boolean {
	return readSyncTargets(field).includes(target);
}

function isPrimaryKey(field: SnapshotField): boolean {
	return field.schema?.is_primary_key === true;
}

function groupFieldsByCollection(fields: SnapshotField[]): Map<string, SnapshotField[]> {
	const groups = new Map<string, SnapshotField[]>();

	for (const field of fields) {
		const group = groups.get(field.collection) ?? [];
		group.push(field);
		groups.set(field.collection, group);
	}

	return groups;
}

/** Primary key first, then by name. */
function sortFields(fields: SnapshotField[], primaryKey: SnapshotField): SnapshotField[] {
	const others = fields.filter((field) => field !== primaryKey).sort((a, b) => compareNames(a.field, b.field));
	return [primaryKey, ...others];
}

/** Plain code-unit comparison, so the order doesn't depend on the runtime's locale. */
function compareNames(a: string, b: string): number {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

function isSingleton(snapshot: Snapshot, collection: string): boolean {
	const meta = snapshot.collections.find((entry) => entry.collection === collection)?.meta;
	return meta?.singleton === true;
}

function relatedCollection(snapshot: Snapshot, field: SnapshotField): string | null {
	const relation = snapshot.relations.find(
		(entry) => entry.collection === field.collection && entry.field === field.field,
	);

	return relation?.related_collection ?? null;
}

/** The m2o reference to a related collection, or `null` when that collection is outside the target. */
function referenceTo(related: string, included: Map<string, SnapshotField>): LocalField['references'] {
	const relatedPrimaryKey = included.get(related);

	if (!relatedPrimaryKey) return null;

	return { collection: related, field: relatedPrimaryKey.field };
}

function toLocalField(field: SnapshotField, primary: boolean, references: LocalField['references']): LocalField {
	return {
		field: field.field,
		type: field.type,
		nullable: primary ? false : (field.schema?.is_nullable ?? true),
		primary,
		default: literalDefault(field),
		references,
	};
}

function literalDefault(field: SnapshotField): LocalField['default'] {
	const schema = field.schema;

	if (!schema || schema.has_auto_increment) return null;

	const value = schema.default_value ?? null;

	if (typeof value !== 'string') return value;
	if (KEYWORD_DEFAULTS.has(value.toUpperCase())) return null;
	if (FUNCTION_DEFAULT.test(value)) return null;

	return value;
}

function error(collection: string, field: string | undefined, message: string): ProjectionIssue {
	return issue('error', collection, field, message);
}

function warning(collection: string, field: string | undefined, message: string): ProjectionIssue {
	return issue('warning', collection, field, message);
}

function issue(
	level: ProjectionIssue['level'],
	collection: string,
	field: string | undefined,
	message: string,
): ProjectionIssue {
	return field === undefined ? { level, collection, message } : { level, collection, field, message };
}
