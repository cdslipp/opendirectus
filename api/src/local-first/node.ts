import { randomUUID } from 'node:crypto';
import { useEnv } from '@directus/env';
import type { Knex } from 'knex';
import getDatabase from '../database/index.js';

const NODE_TABLE = 'directus_sync_node';
const ROWS_TABLE = 'directus_sync_rows';

let cached: Promise<string> | undefined;

/**
 * This node's id, the `origin` of its own changes and the `owner` of the rows it creates
 * (NETWORK_NODES.md): the iroh EndpointId when `IROH_SECRET_KEY` is configured, otherwise an id
 * generated once and kept in `directus_sync_node`.
 */
export function nodeId(): Promise<string> {
	cached ??= resolveNodeId().catch((error) => {
		cached = undefined;
		throw error;
	});

	return cached;
}

async function resolveNodeId(): Promise<string> {
	const secret = useEnv()['IROH_SECRET_KEY'];

	if (secret) {
		// Imported here: `@number0/iroh` is a native addon a node without iroh shouldn't load
		const { SecretKey } = await import('@number0/iroh');
		return SecretKey.fromBytes([...Buffer.from(String(secret), 'base64')])
			.public()
			.toString();
	}

	const knex = getDatabase();

	// One row, id 1: concurrent first starts agree on whichever insert landed
	await knex(NODE_TABLE).insert({ id: 1, node_id: randomUUID() }).onConflict('id').ignore();

	const row = await knex(NODE_TABLE).where('id', 1).first('node_id');
	return row.node_id;
}

/** The recorded owners among `keys`: key -> owner. A key without one is owned by this node. */
export async function ownersOf(knex: Knex, collection: string, keys: string[]): Promise<Map<string, string>> {
	if (keys.length === 0) return new Map();

	const rows = await knex(ROWS_TABLE)
		.select('item_key', 'owner')
		.where('collection', collection)
		.whereIn('item_key', keys);

	return new Map(rows.map((row) => [row.item_key, row.owner]));
}

/** Record `owner` for a row; `replace: false` keeps an owner that's already recorded. */
export async function recordOwner(
	knex: Knex,
	collection: string,
	key: string,
	owner: string,
	{ replace }: { replace: boolean },
): Promise<void> {
	const insert = knex(ROWS_TABLE).insert({ collection, item_key: key, owner }).onConflict(['collection', 'item_key']);

	await (replace ? insert.merge(['owner']) : insert.ignore());
}
