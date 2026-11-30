import { InvalidQueryError } from '@directus/errors';
import type { PrimaryKey } from '@directus/types';
import getDatabase from '../database/index.js';
import { decodeCursor, encodeCursor } from './cursor.js';
import { nodeId, ownersOf } from './node.js';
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
	query: { after?: unknown; limit?: unknown; owner?: unknown },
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
	const owner = parseOwner(query.owner);

	// Without any read access there is nothing to scan, not even to count
	if (!(await canRead(collection, context))) return { items: [], next: null, more: false };

	// Compared by the database, which works for every key type; `_gt` is refused on uuid fields
	const select = getDatabase()(collection).select(primary).orderBy(primary).limit(limit);
	if (after !== undefined) select.where(primary, '>', after);

	const keys: PrimaryKey[] = (await select).map((row) => row[primary]);
	const owned = owner === undefined ? keys : await ownedBy(owner, collection, keys);
	const rows = owned.length > 0 ? await readReadable(collection, owned, context) : [];

	// The cursor follows the scanned keys, so a page of hidden rows still moves forward
	const last = keys.at(-1);

	return {
		items: rows.map((row) => projectItem(fields, row)),
		next: last === undefined ? null : encodeCursor(last, target, collection),
		more: keys.length === limit,
	};
}

/** A node id, to read only the rows that node owns; absent reads every row. */
function parseOwner(value: unknown): string | undefined {
	if (value === undefined) return undefined;

	if (typeof value !== 'string' || value === '') {
		throw new InvalidQueryError({ reason: `"owner" must be a node id` });
	}

	return value;
}

/** The keys among `keys` whose row `owner` owns; a row without a recorded owner is this node's. */
async function ownedBy(owner: string, collection: string, keys: PrimaryKey[]): Promise<PrimaryKey[]> {
	const self = await nodeId();
	const owners = await ownersOf(getDatabase(), collection, keys.map(String));

	return keys.filter((key) => (owners.get(String(key)) ?? self) === owner);
}
