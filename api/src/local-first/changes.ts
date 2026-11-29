import { createHash } from 'node:crypto';
import { ErrorCode, InvalidQueryError, isDirectusError } from '@directus/errors';
import { canonicalJson, TARGET_PATTERN } from '@directus/local-first';
import type { Accountability, Item, SchemaOverview } from '@directus/types';
import getDatabase from '../database/index.js';
import { fetchPermissions } from '../permissions/lib/fetch-permissions.js';
import { fetchPolicies } from '../permissions/lib/fetch-policies.js';
import { ItemsService } from '../services/items.js';
import { type SyncAction, SyncLog, type SyncLogEntry } from './log.js';
import { emptyProjection, useTargetProjections } from './projection.js';

const DEFAULT_LIMIT = 500;
const MAX_LIMIT = 1000;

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

const projections = useTargetProjections();

/** `GET /local-first/:target/changes`, see LOCAL_FIRST_SYNC.md. */
export async function readChanges(
	target: string,
	query: { since?: unknown; limit?: unknown },
	context: { accountability: Accountability | null; schema: SchemaOverview },
): Promise<ChangesPage> {
	if (TARGET_PATTERN.test(target) === false) {
		throw new InvalidQueryError({ reason: `Target "${target}" must match ${TARGET_PATTERN}` });
	}

	const since = parseInteger('since', query.since, 0);
	const limit = Math.min(parseInteger('limit', query.limit, 1) ?? DEFAULT_LIMIT, MAX_LIMIT);

	const knex = getDatabase();
	const log = new SyncLog(knex);
	const projection = (await projections()).get(target) ?? (await emptyProjection(target));
	const collections = [...projection.fields.keys()];

	const hashes = {
		schema_hash: projection.hash,
		permissions_hash: await permissionsHash(collections, context),
	};

	if (since === undefined) {
		return { ...hashes, changes: [], next: await log.head(), more: false };
	}

	const { entries, more } = await log.changesSince(since, collections, limit);
	const items = await readUpserts(entries, context);

	const changes = entries.map((entry): Change => {
		const row = entry.action === 'upsert' ? items.get(entry.collection)?.get(entry.key) : undefined;
		const base = { seq: entry.seq, collection: entry.collection, key: entry.key };

		// A row the user can't read (any more) leaves their device: report it as a delete
		if (!row) return { ...base, action: 'delete', item: null };

		const fields = projection.fields.get(entry.collection)!;
		const item = Object.fromEntries(fields.map((field) => [field, field in row ? row[field] : null]));

		return { ...base, action: 'upsert', item };
	});

	return { ...hashes, changes, next: entries.at(-1)?.seq ?? since, more };
}

/** Read every upserted key under the user's permissions: collection -> key -> row. */
async function readUpserts(
	entries: SyncLogEntry[],
	context: { accountability: Accountability | null; schema: SchemaOverview },
): Promise<Map<string, Map<string, Item>>> {
	const keys = new Map<string, string[]>();

	for (const entry of entries) {
		if (entry.action === 'upsert') keys.set(entry.collection, [...(keys.get(entry.collection) ?? []), entry.key]);
	}

	const result = new Map<string, Map<string, Item>>();

	for (const [collection, collectionKeys] of keys) {
		const primary = context.schema.collections[collection]?.primary;
		if (!primary) continue;

		const service = new ItemsService(collection, { ...context, knex: getDatabase() });

		// `*` returns only the fields the user may read; asking for a field by name could be refused
		const rows = await service.readMany(collectionKeys, { fields: ['*'] }).catch((error) => {
			if (isDirectusError(error, ErrorCode.Forbidden)) return [];
			throw error;
		});

		result.set(collection, new Map(rows.map((row) => [String(row[primary]), row])));
	}

	return result;
}

/** Changes when a policy change hides or reveals rows nobody wrote to; the client then resyncs. */
async function permissionsHash(
	collections: string[],
	context: { accountability: Accountability | null; schema: SchemaOverview },
): Promise<string> {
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

function parseInteger(name: string, value: unknown, min: number): number | undefined {
	if (value === undefined || value === '') return undefined;

	const number = Number(value);

	if (Number.isSafeInteger(number) === false || number < min) {
		throw new InvalidQueryError({ reason: `"${name}" must be an integer of at least ${min}` });
	}

	return number;
}
