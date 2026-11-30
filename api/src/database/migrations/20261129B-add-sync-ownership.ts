import type { Knex } from 'knex';

/** Ownership plus a per-origin change index (NETWORK_NODES.md, step 1). */
export async function up(knex: Knex): Promise<void> {
	// The EndpointId of the node that made the change; null on entries logged before this, which are this node's
	await knex.schema.alterTable('directus_sync_log', (table) => {
		table.string('origin', 255);
		table.index(['origin', 'seq'], 'idx_directus_sync_log_origin_seq');
	});

	// Which node owns a row; a row without one (existing data) is owned by this node
	await knex.schema.createTable('directus_sync_rows', (table) => {
		table.increments('id');
		table.string('collection', 255).notNullable();
		table.string('item_key', 255).notNullable();
		table.string('owner', 255).notNullable();
		table.unique(['collection', 'item_key'], { indexName: 'uniq_directus_sync_rows_collection_item_key' });
	});

	// This node's own id when iroh isn't configured: one row, generated once
	await knex.schema.createTable('directus_sync_node', (table) => {
		table.integer('id').primary();
		table.string('node_id', 255).notNullable();
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('directus_sync_node');
	await knex.schema.dropTable('directus_sync_rows');

	await knex.schema.alterTable('directus_sync_log', (table) => {
		table.dropIndex(['origin', 'seq'], 'idx_directus_sync_log_origin_seq');
		table.dropColumn('origin');
	});
}
