import type { Knex } from 'knex';

export async function up(knex: Knex): Promise<void> {
	await knex.schema.createTable('directus_synchronization', (table) => {
		table.string('key', 255).primary().notNullable();
		table.string('value', 255).notNullable();
		table.bigInteger('numeric_value').nullable();
	});
}

export async function down(knex: Knex): Promise<void> {
	await knex.schema.dropTable('directus_synchronization');
}
