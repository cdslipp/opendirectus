import { hashSchema, type LocalSchema, projectSchema, readSyncTargets, TARGET_PATTERN } from '@directus/local-first';
import type { SchemaOverview, Snapshot } from '@directus/types';
import { getSchema } from '../utils/get-schema.js';
import { getSnapshot } from '../utils/get-snapshot.js';

export interface TargetProjection {
	schema: LocalSchema;
	/** `hashSchema(schema)` */
	hash: string;
	/** Collection -> projected field names, primary key first. */
	fields: Map<string, string[]>;
}

/**
 * `build(snapshot)`, recomputed whenever the schema changes. The cached schema is replaced on every
 * schema change (including `sync` edits), so its identity is the cache key.
 */
export function useSchemaCache<T>(build: (snapshot: Snapshot) => Promise<T>): () => Promise<T> {
	let last: { schema: SchemaOverview; value: Promise<T> } | undefined;

	return async () => {
		const schema = await getSchema();

		if (last?.schema !== schema) {
			const value = getSnapshot({ schema }).then(build);
			last = { schema, value };

			// Don't keep a failed build; the next call retries
			value.catch(() => {
				if (last?.value === value) last = undefined;
			});
		}

		return last.value;
	};
}

/** The full projection of every target named in the schema, for the REST changes endpoint. */
export const useTargetProjections = () =>
	useSchemaCache(async (snapshot) => {
		const targets = new Set(snapshot.fields.flatMap(readSyncTargets).filter((name) => TARGET_PATTERN.test(name)));
		const entries = await Promise.all([...targets].map(async (name) => [name, await project(snapshot, name)] as const));

		return new Map(entries);
	});

/** A target nobody syncs to: no collections. */
export async function emptyProjection(target: string): Promise<TargetProjection> {
	const schema: LocalSchema = { version: 1, target, collections: [] };
	return { schema, hash: await hashSchema(schema), fields: new Map() };
}

async function project(snapshot: Snapshot, target: string): Promise<TargetProjection> {
	const { schema } = projectSchema(snapshot, target);

	return {
		schema,
		hash: await hashSchema(schema),
		fields: new Map(schema.collections.map((c) => [c.collection, c.fields.map((f) => f.field)])),
	};
}
