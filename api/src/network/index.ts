import { useEnv } from '@directus/env';
import getDatabase from '../database/index.js';
import { nodeId } from '../local-first/node.js';
import { targetProjections } from '../local-first/read.js';
import { useLogger } from '../logger/index.js';
import { getSchema } from '../utils/get-schema.js';
import { PeerUnreachableError } from './client.js';
import { networkPeers, networkTarget } from './config.js';
import { replicatedFields } from './forward.js';
import { flushOutbox } from './outbox.js';
import { pullPeer } from './pull.js';

export { forwardingRouter } from './forward.js';

let timer: NodeJS.Timeout | undefined;
let running: Promise<void> | undefined;

/** Peers that didn't answer the last pull, so a long outage is logged once */
const down = new Set<string>();

/**
 * Replicate with the nodes in NETWORK_PEERS over HTTP (NETWORK_NODES.md, step 2): every
 * NETWORK_PULL_INTERVAL ms, send the forwarded writes that wait in the outbox, then pull each
 * peer. No-op without peers.
 */
export async function startNetwork(): Promise<void> {
	const peers = networkPeers();

	if (peers.size === 0 || timer !== undefined) return;

	const interval = Number(useEnv()['NETWORK_PULL_INTERVAL']);

	timer = setInterval(() => void tick(), interval);
	void tick();

	useLogger().info({ peers: peers.size, interval, target: networkTarget() }, 'Network replication started');
}

export async function stopNetwork(): Promise<void> {
	clearInterval(timer);
	timer = undefined;
	await running;
}

/** One round; a round still running when the next is due makes that one a no-op. */
export function tick(): Promise<void> {
	running ??= round().finally(() => (running = undefined));
	return running;
}

async function round(): Promise<void> {
	const logger = useLogger();
	const knex = getDatabase();
	const self = await nodeId();
	const schema = await getSchema();
	const target = networkTarget();
	const peers = networkPeers();
	peers.delete(self);

	try {
		const { sent, failed } = await flushOutbox(peers, { knex, schema, self, fields: replicatedFields });
		if (sent + failed > 0) logger.info({ sent, failed }, 'Sent forwarded writes from the outbox');
	} catch (error) {
		logger.warn(error, 'Failed to send the network outbox');
	}

	const collections = [...((await targetProjections()).get(target)?.fields.keys() ?? [])];

	for (const peer of peers.values()) {
		try {
			const applied = await pullPeer(peer, { knex, schema, self, target, collections });
			if (applied > 0) logger.debug({ peer: peer.id, applied }, 'Pulled changes from node');
			if (down.delete(peer.id)) logger.info('Node "%s" is reachable again', peer.id);
		} catch (error) {
			const unreachable = error instanceof PeerUnreachableError;

			if (!unreachable || !down.has(peer.id)) {
				logger.warn('Pull from node "%s" failed: %s', peer.id, (error as Error).message);
			}

			if (unreachable) down.add(peer.id);
		}
	}
}
