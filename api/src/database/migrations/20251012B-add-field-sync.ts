import type { Knex } from 'knex';

// Dated right after 20251012A-add-field-searchable on purpose: getSchema() selects both columns,
// and later migrations (20251014A, 20251028A, 20260113A) call getSchema(), so on a fresh install
// this column must exist before any of them run. See LOCAL_FIRST_SCHEMA.md.

export async function up(knex: Knex): Promise<void> {
	await knex.schema.alterTable('directus_fields', (table) => {
		table.string('sync').nullable();
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.alterTable('directus_fields', (table) => {
		table.dropColumn('sync');
	});
}
