import type { Snapshot, SnapshotCollection, SnapshotField, SnapshotRelation, Type } from '@directus/types';

type FieldOptions = {
	sync?: string[] | null;
	primary?: boolean;
	nullable?: boolean;
	default?: string | number | boolean | null;
	autoIncrement?: boolean;
};

/** A snapshot field the way `GET /schema/snapshot` returns it, with only the parts that matter here. */
export function field(collection: string, name: string, type: Type, options: FieldOptions = {}): SnapshotField {
	const hasColumn = type !== 'alias';

	const meta = {
		collection,
		field: name,
		group: null,
		hidden: false,
		interface: null,
		display: null,
		options: null,
		display_options: null,
		readonly: false,
		required: false,
		sort: null,
		special: null,
		translations: null,
		width: 'full' as const,
		note: null,
		conditions: null,
		validation: null,
		validation_message: null,
		searchable: true,
	};

	// `sync` is read defensively, because `FieldMeta` may not declare it yet.
	Object.assign(meta, { sync: options.sync ?? null });

	return {
		collection,
		field: name,
		name,
		type,
		// `SnapshotField` intersects `Field`, so its meta type still demands an `id` that snapshots don't carry.
		meta: meta as SnapshotField['meta'],
		schema: hasColumn
			? {
					name,
					table: collection,
					data_type: type,
					default_value: options.default ?? null,
					max_length: null,
					numeric_precision: null,
					numeric_scale: null,
					is_nullable: options.primary ? false : (options.nullable ?? true),
					is_unique: options.primary ?? false,
					is_indexed: options.primary ?? false,
					is_primary_key: options.primary ?? false,
					is_generated: false,
					generation_expression: null,
					has_auto_increment: options.autoIncrement ?? false,
					foreign_key_table: null,
					foreign_key_column: null,
				}
			: null,
	};
}

export function collection(name: string, options: { singleton?: boolean; folder?: boolean } = {}): SnapshotCollection {
	return {
		collection: name,
		meta: {
			collection: name,
			note: null,
			hidden: false,
			singleton: options.singleton ?? false,
			icon: null,
			translations: null,
			versioning: false,
			item_duplication_fields: null,
			accountability: 'all',
			group: null,
			system: false,
		},
		schema: options.folder ? null : { name },
	} as SnapshotCollection;
}

/** A many-to-one relation from `collection.field` to `related`. */
export function m2o(collectionName: string, fieldName: string, related: string): SnapshotRelation {
	return {
		collection: collectionName,
		field: fieldName,
		related_collection: related,
		schema: null,
		// Like fields, the intersected meta type demands an `id` that snapshots don't carry.
		meta: {
			many_collection: collectionName,
			many_field: fieldName,
			one_collection: related,
			one_field: null,
			one_collection_field: null,
			one_allowed_collections: null,
			one_deselect_action: 'nullify',
			junction_field: null,
			sort_field: null,
		} as SnapshotRelation['meta'],
	};
}

export function snapshot(parts: Partial<Pick<Snapshot, 'collections' | 'fields' | 'relations'>>): Snapshot {
	return {
		version: 1,
		directus: '11.0.0',
		vendor: 'postgres',
		collections: parts.collections ?? [],
		fields: parts.fields ?? [],
		systemFields: [],
		relations: parts.relations ?? [],
	};
}

const APP = ['app'];
const APP_ADMIN = ['app', 'admin'];

/**
 * A small, clean blog: no projection errors for target `app`. Fields are listed out of order on
 * purpose, the way the Data Model UI might return them.
 */
export function blogSnapshot(): Snapshot {
	return snapshot({
		collections: [
			collection('settings', { singleton: true }),
			collection('articles'),
			collection('authors'),
			collection('internal_reports'),
		],
		fields: [
			field('articles', 'title', 'string', { sync: APP_ADMIN, nullable: false, default: 'Untitled' }),
			field('articles', 'published_on', 'dateTime', { sync: APP }),
			field('articles', 'author', 'integer', { sync: APP_ADMIN }),
			field('articles', 'id', 'integer', { primary: true, autoIncrement: true }),
			field('articles', 'date_created', 'timestamp', { sync: APP, default: 'CURRENT_TIMESTAMP' }),
			field('articles', 'internal_notes', 'text'),
			field('authors', 'name', 'string', { sync: APP_ADMIN, nullable: false }),
			field('authors', 'id', 'integer', { primary: true, autoIncrement: true }),
			field('authors', 'email', 'string', { sync: ['admin'] }),
			field('settings', 'site_name', 'string', { sync: APP, default: "Acme's site" }),
			field('settings', 'id', 'integer', { primary: true, autoIncrement: true }),
			field('settings', 'maintenance', 'boolean', { sync: APP, nullable: false, default: false }),
			field('internal_reports', 'id', 'uuid', { primary: true }),
			field('internal_reports', 'body', 'text'),
		],
		relations: [m2o('articles', 'author', 'authors')],
	});
}
