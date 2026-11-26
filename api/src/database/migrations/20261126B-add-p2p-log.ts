import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable('directus_p2p_log', (table) => {
		table.bigIncrements('seq').primary();
		table.string('collection', 255).notNullable();
		table.string('action', 16).notNullable();
		table.string('item_key', 255).notNullable();
		table.text('payload').nullable();
		table.string('timestamp', 64).notNullable();
		table.string('issuer', 128).notNullable();
		table.string('signature', 255).notNullable();
		table.index(['collection', 'seq'], 'idx_directus_p2p_log_collection_seq');
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('directus_p2p_log');
}
