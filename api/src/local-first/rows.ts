import { InvalidQueryError } from '@directus/errors';
import type { PrimaryKey, SchemaOverview } from '@directus/types';
import getDatabase from '../database/index.js';
import { validateKeys } from '../utils/validate-keys.js';
import { assertTarget, parseLimit, projectItem, type ReadContext, readReadable, targetProjections } from './read.js';

export interface RowsPage {
	items: Record<string, unknown>[];
	/** The last primary key scanned, to send as `after`; `null` when none was left */
	next: PrimaryKey | null;
	more: boolean;
}

/** `GET /local-first/:target/rows/:collection`, see LOCAL_FIRST_SYNC.md. */
export async function readRows(
	target: string,
	collection: string,
	query: { after?: unknown; limit?: unknown },
	context: ReadContext,
): Promise<RowsPage> {
	assertTarget(target);

	const limit = parseLimit(query.limit);
	const fields = (await targetProjections()).get(target)?.fields.get(collection);
	const primary = context.schema.collections[collection]?.primary;

	// Only projected collections: the keys below are read without permissions
	if (!fields || !primary) {
		throw new InvalidQueryError({ reason: `Collection "${collection}" not found in target "${target}"` });
	}

	const after = parseAfter(query.after, collection, primary, context.schema);

	// Compared by the database, which works for every key type; `_gt` is refused on uuid fields
	const select = getDatabase()(collection).select(primary).orderBy(primary).limit(limit);
	if (after !== undefined) select.where(primary, '>', after);

	const keys: PrimaryKey[] = (await select).map((row) => row[primary]);
	const rows = keys.length > 0 ? await readReadable(collection, keys, context) : [];

	// The cursor follows the scanned keys, so a page of hidden rows still moves forward
	return {
		items: rows.map((row) => projectItem(fields, row)),
		next: keys.at(-1) ?? null,
		more: keys.length === limit,
	};
}

function parseAfter(value: unknown, collection: string, primary: string, schema: SchemaOverview): string | undefined {
	if (value === undefined) return undefined;

	const invalid = new InvalidQueryError({ reason: `"after" must be a primary key of "${collection}"` });

	if (typeof value !== 'string') throw invalid;

	// A malformed uuid or integer would be a database error
	try {
		validateKeys(schema, collection, primary, value);
	} catch {
		throw invalid;
	}

	return value;
}
