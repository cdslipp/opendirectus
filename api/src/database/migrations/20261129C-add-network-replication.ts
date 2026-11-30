import type { Knex } from 'knex';

/** Node-to-node replication (NETWORK_NODES.md, step 2). */
export async function up(knex: Knex): Promise<void> {
	// How far this node has applied each peer's changes: a `seq` of that peer's log
	await knex.schema.createTable('directus_network_cursors', (table) => {
		table.string('peer', 255).primary();
		table.bigInteger('seq').notNullable().defaultTo(0);
	});

	// Writes to rows another node owns, waiting for that owner to be reachable
	await knex.schema.createTable('directus_network_outbox', (table) => {
		table.increments('id');
		table.string('owner', 255).notNullable();
		table.string('collection', 255).notNullable();
		table.string('action', 16).notNullable();
		table.string('item_key', 255).notNullable();
		table.text('payload');
		table.uuid('user');
		table.timestamp('created_at').notNullable().defaultTo(knex.fn.now());
		// Set when the owner refused the write; such an entry isn't retried
		table.text('error');
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('directus_network_outbox');
	await knex.schema.dropTable('directus_network_cursors');
}
