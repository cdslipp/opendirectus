import { useEnv } from '@directus/env';
import type { SchemaOverview } from '@directus/types';
import getDatabase from '../database/index.js';
import { irohConfigAvailable, irohReady } from '../iroh/index.js';
import { useLogger } from '../logger/index.js';
import { getSchema } from '../utils/get-schema.js';
import { getRoomHash } from '../websocket/collab/room.js';
import { getCollabHandler } from '../websocket/handlers/index.js';
import { PresenceMesh } from './lib/mesh.js';
import { heartbeatTtl, type RemoteMember, remoteMembers } from './lib/remote-members.js';
import { DEFAULT_PRESENCE_ALPN, type PresenceHeartbeat, type PresenceRoom } from './types.js';

export { remoteMembers } from './lib/remote-members.js';
export * from './types.js';

/** The name of a member who has none */
const ANONYMOUS = 'Member';

let mesh: PresenceMesh | undefined;
let timer: NodeJS.Timeout | undefined;

/**
 * Start sharing collab presence with the nodes in PRESENCE_PEERS over `directus/presence/0`, on
 * the shared iroh endpoint. No-op unless `PRESENCE_ENABLED=true` and iroh is configured.
 *
 * @see NETWORK_NODES.md, Presence
 */
export async function startPresence(): Promise<void> {
	const env = useEnv();

	if (env['PRESENCE_ENABLED'] !== true || mesh !== undefined) return;

	const logger = useLogger();

	if (irohConfigAvailable() === false) {
		logger.warn('PRESENCE_ENABLED is true, but iroh is not configured (set IROH_SECRET_KEY). Presence disabled.');
		return;
	}

	// Loaded here, not at the top: it pulls in the native iroh addon
	const { parsePeers } = await import('../iroh/lib/peers.js');
	const peers = parsePeers((env['PRESENCE_PEERS'] as unknown[] | undefined) ?? []);
	const interval = Number(env['PRESENCE_INTERVAL']);
	const { endpoint, router } = await irohReady();

	if (peers.length === 0) logger.warn('PRESENCE_ENABLED is true, but PRESENCE_PEERS is empty.');

	mesh = new PresenceMesh({
		endpoint,
		peers,
		alpn: DEFAULT_PRESENCE_ALPN,
		interval,
		snapshot: localRooms,
		onHeartbeat: (peer, heartbeat) =>
			remoteMembers.set(peer, remoteRooms(peer, heartbeat), heartbeatTtl(heartbeat.interval)),
		onPeerGone: (peer) => remoteMembers.drop(peer),
		onError: (error) => logger.debug(error, 'Presence transport error'),
	});

	router.register(DEFAULT_PRESENCE_ALPN, (connection) => mesh?.handleConnection(connection));
	mesh.start();

	timer = setInterval(() => {
		remoteMembers.expire();
		void mesh?.beat();
	}, interval);

	logger.info({ peers: peers.length, interval }, 'Presence listening on %s', DEFAULT_PRESENCE_ALPN);
}

export async function stopPresence(): Promise<void> {
	const current = mesh;

	mesh = undefined;
	clearInterval(timer);
	timer = undefined;

	if (current === undefined) return;

	try {
		(await irohReady()).router.unregister(DEFAULT_PRESENCE_ALPN);
	} catch {
		// Endpoint may already be shutting down
	}

	await current.stop();
	remoteMembers.clear();
}

/** This node's own collab members, per room, for the rooms peers may see */
async function localRooms(): Promise<PresenceRoom[]> {
	const manager = getCollabHandler()?.roomManager;

	if (manager === undefined) return [];

	const schema = await getSchema();
	const rooms: PresenceRoom[] = [];

	for (const room of Object.values(manager.rooms)) {
		// TODO(NETWORK_NODES.md, Presence): send a room only to peers whose account may read the item,
		// once step 2 gives nodes accounts on each other. Until then every peer sees the same rooms:
		// those on collections that are synced at all
		if (isSynced(schema, room.collection) === false) continue;

		const [clients, focuses] = await Promise.all([room.getClients(), room.getFocuses()]);
		const local = clients.filter((client) => room.messenger.hasClient(client.uid));

		if (local.length === 0) continue;

		const names = await displayNames(local.map((client) => client.accountability.user!));

		rooms.push({
			collection: room.collection,
			item: room.item,
			version: room.version,
			members: local.map((client) => ({
				uid: String(client.uid),
				user: client.accountability.user!,
				name: names.get(client.accountability.user!) ?? ANONYMOUS,
				color: client.color,
				field: focuses[client.uid] ?? null,
			})),
		});
	}

	return rooms;
}

/** A heartbeat's rooms as remote members per room uid */
function remoteRooms(node: string, heartbeat: PresenceHeartbeat): Map<string, RemoteMember[]> {
	return new Map(
		heartbeat.rooms.map((room) => [
			getRoomHash(room.collection, room.item, room.version),
			room.members.map((member) => ({
				connection: `${node}:${member.uid}`,
				node,
				user: member.user,
				name: member.name,
				color: member.color,
				field: member.field,
			})),
		]),
	);
}

function isSynced(schema: SchemaOverview, collection: string): boolean {
	return Object.values(schema.collections[collection]?.fields ?? {}).some((field) => field.sync?.length > 0);
}

/**
 * The name each user goes by on other nodes: first and last name, else "Member". It leaves this node,
 * so it's never made from anything else, an email address least of all.
 */
async function displayNames(users: string[]): Promise<Map<string, string>> {
	const rows: { id: string; first_name: string | null; last_name: string | null }[] = await getDatabase()
		.select('id', 'first_name', 'last_name')
		.from('directus_users')
		.whereIn('id', [...new Set(users)]);

	return new Map(
		rows.map((row) => {
			const names = [row.first_name, row.last_name].map((name) => name?.trim()).filter(Boolean);
			return [row.id, names.join(' ') || ANONYMOUS];
		}),
	);
}
