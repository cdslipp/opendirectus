import { InvalidQueryError } from '@directus/errors';
import type { PrimaryKey } from '@directus/types';
import getDatabase from '../database/index.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import {
	assertTarget,
	canRead,
	parseLimit,
	projectItem,
	type ReadContext,
	readReadable,
	targetProjections,
} from './read.js';

export interface RowsPage {
	items: Record<string, unknown>[];
	/** An opaque cursor at the last key scanned, to send as `after`; `null` when none was scanned */
	next: string | null;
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

	const after = query.after === undefined ? undefined : decodeCursor(query.after, target, collection);

	// Without any read access there is nothing to scan, not even to count
	if (!(await canRead(collection, context))) return { items: [], next: null, more: false };

	// Compared by the database, which works for every key type; `_gt` is refused on uuid fields
	const select = getDatabase()(collection).select(primary).orderBy(primary).limit(limit);
	if (after !== undefined) select.where(primary, '>', after);

	const keys: PrimaryKey[] = (await select).map((row) => row[primary]);
	const rows = keys.length > 0 ? await readReadable(collection, keys, context) : [];

	// The cursor follows the scanned keys, so a page of hidden rows still moves forward
	const last = keys.at(-1);

	return {
		items: rows.map((row) => projectItem(fields, row)),
		next: last === undefined ? null : encodeCursor(last, target, collection),
		more: keys.length === limit,
	};
}
