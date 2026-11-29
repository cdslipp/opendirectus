import type { Type } from '@directus/types';

/** One target's local schema: the contract shared by the PWA, the Tauri node and the p2p manifest. */
export type LocalSchema = {
	version: 1;
	target: string;
	collections: LocalCollection[];
};

export type LocalCollection = {
	/** Directus collection name, used as the table name */
	collection: string;
	/** Primary key field */
	primary: string;
	singleton: boolean;
	fields: LocalField[];
};

export type LocalField = {
	/** Directus field name, used as the column name */
	field: string;
	/** The Directus type, never translated in the JSON */
	type: Type;
	nullable: boolean;
	primary: boolean;
	/** Literal defaults only; database functions such as `now()` become `null` */
	default: string | number | boolean | null;
	/** Many-to-one target, only when the related collection is in the target too */
	references: { collection: string; field: string } | null;
};

export type ProjectionIssue = {
	level: 'error' | 'warning';
	collection: string;
	field?: string;
	message: string;
};

export type ProjectionResult = {
	schema: LocalSchema;
	issues: ProjectionIssue[];
};

/** Directus types that are stored in a local column. */
export type ColumnType = Exclude<Type, 'alias' | 'unknown' | 'hash'>;
