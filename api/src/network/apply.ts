import type { Item, SchemaOverview } from '@directus/types';
import type { Knex } from 'knex';
import { replicationItemsService } from '../local-first/hooks.js';

/** A change from the node that owns the row, as the `changes` feed reports it. */
export interface ReplicatedChange {
	collection: string;
	key: string;
	action: 'upsert' | 'delete';
	item: Record<string, unknown> | null;
	/** The node that made the change, which owns the row */
	origin: string;
}

/**
 * Apply a change on this replica as replication: create the row if it's missing, else update it,
 * or delete it. Directus validation and hooks run; the log records it under `origin`, not as ours.
 * Replays are harmless. A collection or field this node doesn't have is skipped.
 */
export async function applyChange(knex: Knex, schema: SchemaOverview, change: ReplicatedChange): Promise<void> {
	const collection = schema.collections[change.collection];
	if (!collection) return;

	const primary = collection.primary;
	const service = replicationItemsService(change.collection, change.origin, { knex, schema });
	const existing = await knex(change.collection).where(primary, change.key).first(primary);

	if (change.action === 'delete' || change.item === null) {
		if (existing) await service.deleteOne(existing[primary]);
		return;
	}

	const values: Item = {};

	for (const [field, value] of Object.entries(change.item)) {
		if (field !== primary && collection.fields[field] && !collection.fields[field].alias) values[field] = value;
	}

	if (existing) {
		await service.updateOne(existing[primary], values);
	} else {
		await service.createOne({ ...values, [primary]: change.item[primary] ?? change.key });
	}
}
