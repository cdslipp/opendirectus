import type { Item, SchemaOverview } from '@directus/types';
import type { Knex } from 'knex';
import { useLogger } from '../logger/index.js';
import { applyChange } from './apply.js';
import { requestPeer } from './client.js';
import type { Peer } from './config.js';

/** The id of the user who made a forwarded write. The owner logs it; it never grants anything. */
export const FORWARDED_USER_HEADER = 'x-directus-forwarded-user';
/** The node that forwarded the write */
export const FORWARDED_NODE_HEADER = 'x-directus-forwarded-node';

export type WriteAction = 'create' | 'update' | 'delete';

/** A write to a row another node owns, as this node received it. */
export interface Write {
	owner: string;
	collection: string;
	action: WriteAction;
	key: string;
	/** The request body; `null` for a delete */
	payload: Item | null;
	/** Who made it here, for the owner's log */
	user: string | null;
}

export type SendResult =
	| { result: 'applied'; item: Item | null }
	| { result: 'rejected'; status: number; body: unknown };

export interface SendContext {
	knex: Knex;
	schema: SchemaOverview;
	/** This node's id */
	self: string;
	/** The fields of `collection` nodes replicate, to keep only those of the owner's row */
	fields: (collection: string) => Promise<string[] | undefined>;
	/** Swapped in tests */
	request?: typeof requestPeer;
}

/**
 * Send a write to the node that owns the row, through its REST API, under the account this node
 * holds there. When the owner accepts it, apply the row it answers with here, as replication from
 * the owner, so this replica shows the write at once. Throws `PeerUnreachableError` when there is
 * no answer.
 */
export async function sendWrite(peer: Peer, write: Write, context: SendContext): Promise<SendResult> {
	const request = context.request ?? requestPeer;
	const path = `/items/${encodeURIComponent(write.collection)}`;
	const keyPath = `${path}/${encodeURIComponent(write.key)}`;

	const { status, body } = await request(
		peer,
		{ create: 'POST', update: 'PATCH', delete: 'DELETE' }[write.action],
		write.action === 'create' ? path : keyPath,
		{
			// The whole row back, to apply here; the caller's own `fields` are applied when it's read here
			query: write.action === 'delete' ? {} : { fields: '*' },
			body: write.payload ?? undefined,
			headers: {
				[FORWARDED_NODE_HEADER]: context.self,
				...(write.user ? { [FORWARDED_USER_HEADER]: write.user } : {}),
			},
		},
	);

	if (status < 200 || status >= 300) return { result: 'rejected', status, body };

	const item: Item | null = write.action === 'delete' ? null : (body?.data ?? null);
	const fields = await context.fields(write.collection);

	const projected =
		item && fields ? Object.fromEntries(fields.filter((f) => f in item).map((f) => [f, item[f]])) : item;

	// The owner has it: should applying it here fail, the next pull from the owner brings it
	await applyChange(context.knex, context.schema, {
		collection: write.collection,
		key: write.key,
		action: write.action === 'delete' || projected === null ? 'delete' : 'upsert',
		item: projected,
		origin: write.owner,
	}).catch((error) => useLogger().warn(error, 'Failed to apply a forwarded write to %s here', write.collection));

	return { result: 'applied', item };
}
