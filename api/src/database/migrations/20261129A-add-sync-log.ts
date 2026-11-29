import type { Knex } from 'knex';
import { up as createP2PLog } from './20261126B-add-p2p-log.js';

/** The local-first change index (LOCAL_FIRST_SYNC.md). Replaces `directus_p2p_log`. */
export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable('directus_sync_log', (table) => {
		table.bigIncrements('seq');
		table.string('collection', 255).notNullable();
		table.string('item_key', 255).notNullable();
		table.string('action', 8).notNullable();
		table.timestamp('timestamp', { useTz: true }).notNullable().defaultTo(knex.fn.now());
		table.index(['collection', 'seq'], 'idx_directus_sync_log_collection_seq');
	});

	await knex.schema.dropTableIfExists('directus_p2p_log');
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('directus_sync_log');

	// Its rows can't be rebuilt from the index, but the table must exist for 20261126B's down
	if ((await knex.schema.hasTable('directus_p2p_log')) === false) await createP2PLog(knex);
}
