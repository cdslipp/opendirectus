import type { Knex } from 'knex';

const TABLE = 'directus_network_cursors';

/** The `seq` of the peer's log this node has applied up to; `undefined` before the initial sync. */
export async function readCursor(knex: Knex, peer: string): Promise<number | undefined> {
	const row = await knex(TABLE).where('peer', peer).first('seq');
	return row ? Number(row.seq) : undefined;
}

export async function writeCursor(knex: Knex, peer: string, seq: number): Promise<void> {
	await knex(TABLE).insert({ peer, seq }).onConflict('peer').merge(['seq']);
}
