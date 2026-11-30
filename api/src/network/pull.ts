import type { SchemaOverview } from '@directus/types';
import type { Knex } from 'knex';
import type { ChangesPage } from '../local-first/changes.js';
import type { RowsPage } from '../local-first/rows.js';
import { applyChange, type ReplicatedChange } from './apply.js';
import { getFromPeer, PeerResponseError } from './client.js';
import type { Peer } from './config.js';
import { readCursor, writeCursor } from './cursors.js';

const PAGE_SIZE = 500;

export interface PullContext {
	knex: Knex;
	schema: SchemaOverview;
	/** This node's id */
	self: string;
	/** The sync target nodes replicate */
	target: string;
	/** The collections this node has in that target */
	collections: string[];
	/** Swapped in tests */
	get?: typeof getFromPeer;
	apply?: typeof applyChange;
}

/**
 * Bring this replica up to date with the rows `peer` owns, the way the browser client syncs
 * (LOCAL_FIRST_SYNC.md): the first time, read the head, page the rows, then follow the changes
 * feed from that head. One cursor per peer, over its log.
 *
 * It reads only the peer's own changes (`origin`) and rows (`owner`). Rows the peer holds as a
 * replica come from their owner, never through a third node: the feed is current state without a
 * version, so a relayed copy could overwrite a newer one, and two replicas would echo each other's
 * applies forever.
 *
 * @returns how many changes and rows were applied
 */
export async function pullPeer(peer: Peer, context: PullContext): Promise<number> {
	const { knex, target } = context;
	const get = context.get ?? getFromPeer;

	let cursor = await readCursor(knex, peer.id);
	let applied = 0;

	if (cursor === undefined) {
		// The head first: a write landing while rows are paged is then in the changes after it
		const { next: head } = await get<ChangesPage>(peer, `/local-first/${target}/changes`, { origin: peer.id });

		for (const collection of context.collections) applied += await pullRows(peer, collection, context);

		await writeCursor(knex, peer.id, head);
		cursor = head;
	}

	for (let more = true; more; ) {
		const page: ChangesPage = await get<ChangesPage>(peer, `/local-first/${target}/changes`, {
			since: cursor,
			origin: peer.id,
			limit: PAGE_SIZE,
		});

		// Our own changes coming back, should the peer ever serve them
		const changes = page.changes.filter((change) => change.origin !== context.self);

		await applyPage(context, changes, (trx) => writeCursor(trx, peer.id, page.next));

		applied += changes.length;
		cursor = page.next;
		more = page.more;
	}

	return applied;
}

/** Page one collection's rows that `peer` owns. */
async function pullRows(peer: Peer, collection: string, context: PullContext): Promise<number> {
	const get = context.get ?? getFromPeer;
	const primary = context.schema.collections[collection]?.primary;
	if (!primary) return 0;

	let applied = 0;
	let after: string | undefined;

	for (let more = true; more; ) {
		let page: RowsPage;

		try {
			page = await get<RowsPage>(peer, `/local-first/${context.target}/rows/${collection}`, {
				owner: peer.id,
				after,
				limit: PAGE_SIZE,
			});
		} catch (error) {
			// The peer doesn't sync this collection to the target
			if (error instanceof PeerResponseError && error.status === 400 && after === undefined) return applied;
			throw error;
		}

		const changes = page.items.map(
			(item): ReplicatedChange => ({
				collection,
				key: String(item[primary]),
				action: 'upsert',
				item,
				origin: peer.id,
			}),
		);

		await applyPage(context, changes);

		applied += changes.length;
		after = page.next ?? undefined;
		more = page.more;
	}

	return applied;
}

/** A page applies in one transaction, with the cursor that follows it. */
async function applyPage(
	{ knex, schema, apply = applyChange }: PullContext,
	changes: ReplicatedChange[],
	after?: (trx: Knex.Transaction) => Promise<void>,
): Promise<void> {
	await knex.transaction(async (trx) => {
		for (const change of changes) await apply(trx, schema, change);
		await after?.(trx);
	});
}
