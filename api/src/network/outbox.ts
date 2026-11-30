import type { Knex } from 'knex';
import { useLogger } from '../logger/index.js';
import { PeerUnreachableError } from './client.js';
import type { Peer } from './config.js';
import { type SendContext, sendWrite, type Write } from './send.js';

const TABLE = 'directus_network_outbox';

interface Entry {
	id: number;
	owner: string;
	collection: string;
	action: Write['action'];
	item_key: string;
	payload: string | null;
	user: string | null;
}

/** Keep a write for its owner, to send once the owner is reachable. Returns the entry's id. */
export async function enqueue(knex: Knex, write: Write): Promise<number> {
	const [inserted] = await knex(TABLE)
		.insert({
			owner: write.owner,
			collection: write.collection,
			action: write.action,
			item_key: write.key,
			payload: write.payload === null ? null : JSON.stringify(write.payload),
			user: write.user,
			created_at: new Date(),
		})
		.returning('id');

	return Number(typeof inserted === 'object' && inserted !== null ? inserted.id : inserted);
}

/** Whether writes for `owner` are waiting: a new one then waits behind them, to keep their order. */
export async function hasPending(knex: Knex, owner: string): Promise<boolean> {
	return (await knex(TABLE).where('owner', owner).whereNull('error').first('id')) !== undefined;
}

/**
 * Send the waiting writes, oldest first. An owner that doesn't answer keeps the rest of its writes
 * waiting; one that refuses a write gets it marked with the error, and it isn't sent again.
 */
export async function flushOutbox(
	peers: Map<string, Peer>,
	context: SendContext,
): Promise<{ sent: number; failed: number }> {
	const logger = useLogger();
	const entries: Entry[] = await context.knex(TABLE).whereNull('error').orderBy('id');
	const waiting = new Set<string>();
	const counts = { sent: 0, failed: 0 };

	for (const entry of entries) {
		const peer = peers.get(entry.owner);
		if (!peer || waiting.has(entry.owner)) continue;

		const write: Write = {
			owner: entry.owner,
			collection: entry.collection,
			action: entry.action,
			key: entry.item_key,
			payload: entry.payload === null ? null : JSON.parse(entry.payload),
			user: entry.user,
		};

		try {
			const sent = await sendWrite(peer, write, context);

			// Refused our own token: a configuration problem, not this write's; retry later
			if (sent.result === 'rejected' && sent.status === 401) {
				waiting.add(entry.owner);
				logger.warn('Node "%s" refused this node\'s token; forwarded writes wait', entry.owner);
				continue;
			}

			if (sent.result === 'rejected') {
				await context
					.knex(TABLE)
					.where('id', entry.id)
					.update({ error: JSON.stringify(sent.body) });

				counts.failed++;
				continue;
			}

			await context.knex(TABLE).where('id', entry.id).delete();
			counts.sent++;
		} catch (error) {
			waiting.add(entry.owner);
			if (!(error instanceof PeerUnreachableError)) logger.warn(error, 'Failed to send a forwarded write');
		}
	}

	return counts;
}
