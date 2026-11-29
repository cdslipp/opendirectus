import { createHash } from 'node:crypto';
import { canonicalJson } from '@directus/local-first';
import type { Item } from '@directus/types';
import getDatabase from '../database/index.js';
import { fetchPermissions } from '../permissions/lib/fetch-permissions.js';
import { fetchPolicies } from '../permissions/lib/fetch-policies.js';
import { type SyncAction, SyncLog, type SyncLogEntry } from './log.js';
import { emptyProjection } from './projection.js';
import {
	assertTarget,
	canRead,
	parseInteger,
	parseLimit,
	projectItem,
	type ReadContext,
	readReadable,
	targetProjections,
} from './read.js';

export interface Change {
	seq: number;
	collection: string;
	key: string;
	action: SyncAction;
	item: Record<string, unknown> | null;
}

export interface ChangesPage {
	schema_hash: string;
	permissions_hash: string;
	changes: Change[];
	next: number;
	more: boolean;
}

/** `GET /local-first/:target/changes`, see LOCAL_FIRST_SYNC.md. */
export async function readChanges(
	target: string,
	query: { since?: unknown; limit?: unknown },
	context: ReadContext,
): Promise<ChangesPage> {
	assertTarget(target);

	const since = parseInteger('since', query.since, 0);
	const limit = parseLimit(query.limit);

	const knex = getDatabase();
	const log = new SyncLog(knex);
	const projection = (await targetProjections()).get(target) ?? (await emptyProjection(target));
	const collections = [...projection.fields.keys()];

	const hashes = {
		schema_hash: projection.hash,
		permissions_hash: await permissionsHash(collections, context),
	};

	if (since === undefined) {
		return { ...hashes, changes: [], next: await log.head(), more: false };
	}

	const { entries, more } = await log.changesSince(since, collections, limit);

	const readableCollections = new Set<string>();

	for (const collection of collections) {
		if (await canRead(collection, context)) readableCollections.add(collection);
	}

	const readableEntries = entries.filter((entry) => readableCollections.has(entry.collection));
	const items = await readUpserts(readableEntries, context);

	const changes = readableEntries.map((entry): Change => {
		const row = entry.action === 'upsert' ? items.get(entry.collection)?.get(entry.key) : undefined;
		const base = { seq: entry.seq, collection: entry.collection, key: entry.key };

		// A row the user can't read (any more) leaves their device: report it as a delete
		if (!row) return { ...base, action: 'delete', item: null };

		return { ...base, action: 'upsert', item: projectItem(projection.fields.get(entry.collection)!, row) };
	});

	return { ...hashes, changes, next: entries.at(-1)?.seq ?? since, more };
}

/** Read every upserted key under the user's permissions: collection -> key -> row. */
async function readUpserts(entries: SyncLogEntry[], context: ReadContext): Promise<Map<string, Map<string, Item>>> {
	const keys = new Map<string, string[]>();

	for (const entry of entries) {
		if (entry.action === 'upsert') keys.set(entry.collection, [...(keys.get(entry.collection) ?? []), entry.key]);
	}

	const result = new Map<string, Map<string, Item>>();

	for (const [collection, collectionKeys] of keys) {
		const primary = context.schema.collections[collection]?.primary;
		if (!primary) continue;

		const rows = await readReadable(collection, collectionKeys, context);

		result.set(collection, new Map(rows.map((row) => [String(row[primary]), row])));
	}

	return result;
}

/** Changes when a policy change hides or reveals rows nobody wrote to; the client then resyncs. */
async function permissionsHash(collections: string[], context: ReadContext): Promise<string> {
	const { accountability, schema } = context;

	if (accountability === null || accountability.admin) return 'admin';
	if (collections.length === 0) return sha256([]);

	const knex = getDatabase();
	const policies = await fetchPolicies(accountability, { schema, knex });

	const permissions = await fetchPermissions(
		{ action: 'read', policies, accountability, collections },
		{ schema, knex },
	);

	return sha256(permissions.map((permission) => canonicalJson(permission)).sort());
}

function sha256(value: unknown): string {
	return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
