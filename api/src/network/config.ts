import { useEnv } from '@directus/env';

/** A node this one replicates from and forwards writes to (NETWORK_NODES.md). */
export interface Peer {
	/** The peer's node id: the `origin` of its changes and the `owner` of its rows */
	id: string;
	/** Base URL of the peer's API, e.g. `https://theatre.example.org` */
	url: string;
	/** Static token of the account this node holds on the peer */
	token: string;
}

/**
 * `NETWORK_PEERS`: a JSON array of `{ id, url, token }`, or a comma list of `id|url|token`.
 * Anything else is refused at start, so a typo doesn't silently stop replication.
 */
export function parsePeers(value: unknown): Peer[] {
	if (value === undefined || value === null || value === '') return [];

	const entries = typeof value === 'string' ? value.split(',').map((entry) => entry.trim()) : value;

	if (!Array.isArray(entries)) throw new Error('NETWORK_PEERS must be a JSON array or a comma list of id|url|token');

	return entries.filter((entry) => entry !== '').map(parsePeer);
}

function parsePeer(entry: unknown): Peer {
	const [id, url, token] =
		typeof entry === 'string'
			? entry.split('|').map((part) => part.trim())
			: [(entry as any)?.id, (entry as any)?.url, (entry as any)?.token];

	for (const [name, part] of Object.entries({ id, url, token })) {
		if (typeof part !== 'string' || part === '') {
			throw new Error(`NETWORK_PEERS: every peer needs an "${name}", got ${JSON.stringify(entry)}`);
		}
	}

	return { id: id!, url: url!.replace(/\/+$/, ''), token: token! };
}

/** The configured peers by id. */
export function networkPeers(): Map<string, Peer> {
	return new Map(parsePeers(useEnv()['NETWORK_PEERS']).map((peer) => [peer.id, peer]));
}

/** The sync target nodes replicate. */
export function networkTarget(): string {
	return String(useEnv()['NETWORK_TARGET'] ?? 'node');
}
