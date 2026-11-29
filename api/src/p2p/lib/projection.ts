import {
	hashSchema,
	type LocalSchema,
	type ProjectionIssue,
	projectSchema,
	readSyncTargets,
} from '@directus/local-first';
import type { Snapshot } from '@directus/types';

export interface P2PProjection {
	/** The target's local schema, restricted to the exported collections. */
	schema: LocalSchema;
	/** `hashSchema(schema)` */
	hash: string;
	/** Exported collection -> projected field names, primary key first. */
	fields: Map<string, string[]>;
	/** Projection issues, plus a warning for each public collection with no fields synced to the target. */
	issues: ProjectionIssue[];
}

/**
 * The p2p view of the local-first projection: collections that are both public and in the target,
 * each with only its projected fields. See LOCAL_FIRST_SCHEMA.md, "Decentralized".
 */
export async function buildProjection(
	snapshot: Snapshot,
	target: string,
	publicCollections: string[],
): Promise<P2PProjection> {
	const projected = projectSchema(snapshot, target);
	const isPublic = new Set(publicCollections);
	const exported = projected.schema.collections.filter((collection) => isPublic.has(collection.collection));
	const names = new Set(exported.map((collection) => collection.collection));

	// Like projectSchema for collections outside the target: never reference a table the node won't receive
	const collections = exported.map((collection) => ({
		...collection,
		fields: collection.fields.map((field) =>
			field.references && !names.has(field.references.collection) ? { ...field, references: null } : field,
		),
	}));

	const schema: LocalSchema = { ...projected.schema, collections };
	const issues = [...projected.issues];

	for (const collection of publicCollections) {
		const synced = snapshot.fields.some(
			(field) => field.collection === collection && readSyncTargets(field).includes(target),
		);

		if (synced) continue;

		issues.push({
			level: 'warning',
			collection,
			message: `Collection is in P2P_PUBLIC_COLLECTIONS but has no fields synced to "${target}", so it is not exported`,
		});
	}

	return {
		schema,
		hash: await hashSchema(schema),
		fields: new Map(collections.map((collection) => [collection.collection, collection.fields.map((f) => f.field)])),
		issues,
	};
}
