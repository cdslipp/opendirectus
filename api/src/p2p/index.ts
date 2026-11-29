import { useEnv } from '@directus/env';
import { ErrorCode, isDirectusError } from '@directus/errors';
import type { PrimaryKey } from '@directus/types';
import type { SecretKey } from '@number0/iroh';
import getDatabase from '../database/index.js';
import { irohConfigAvailable, irohReady } from '../iroh/index.js';
import { onSyncLogAppend } from '../local-first/hooks.js';
import { SyncLog } from '../local-first/log.js';
import { useSchemaCache } from '../local-first/projection.js';
import { useLogger } from '../logger/index.js';
import { ItemsService } from '../services/items.js';
import { getSchema } from '../utils/get-schema.js';
import { buildProjection, type P2PProjection } from './lib/projection.js';
import { P2PServer } from './lib/server.js';
import { DEFAULT_P2P_ALPN } from './types.js';

export { P2PServer } from './lib/server.js';
export { canonicalJson, signingBytes, signPayload, verifyPayload } from './lib/sign.js';
export { encodeFrame, readFrame, writeFrame } from './lib/framing.js';
export * from './types.js';

let activeServer: P2PServer | undefined;
let registeredAlpn: string | undefined;
let stopBroadcasting: (() => void) | undefined;

/** Whether the opt-in P2P community-node data layer is enabled. */
export function p2pConfigAvailable(): boolean {
	const env = useEnv();
	return env['P2P_ENABLED'] === true;
}

/**
 * Start the env-gated `directus/p2p/0` exporter on the shared iroh endpoint.
 *
 * No-op unless `P2P_ENABLED=true`. Requires iroh to be configured (`IROH_SECRET_KEY`).
 */
export async function startP2P(): Promise<void> {
	if (p2pConfigAvailable() === false || activeServer !== undefined) return;

	const logger = useLogger();

	if (irohConfigAvailable() === false) {
		logger.warn('P2P_ENABLED is true, but iroh is not configured (set IROH_SECRET_KEY). P2P exporter disabled.');
		return;
	}

	const env = useEnv();

	const collections = ((env['P2P_PUBLIC_COLLECTIONS'] as unknown[] | undefined) ?? [])
		.map((c) => String(c).trim())
		.filter((c) => c.length > 0 && c.startsWith('directus_') === false);

	if (collections.length === 0) {
		logger.warn('P2P_ENABLED is true, but P2P_PUBLIC_COLLECTIONS is empty. P2P exporter has nothing to replicate.');
	}

	const target = (env['P2P_SYNC_TARGET'] as string | undefined) ?? 'admin';
	const projection = useSchemaCache((snapshot) => buildProjection(snapshot, target, collections));

	for (const issue of (await projection()).issues) {
		const where = issue.field ? `${issue.collection}.${issue.field}` : issue.collection;
		logger.warn('P2P projection (target "%s"): %s: %s', target, where, issue.message);
	}

	const { endpoint, router } = await irohReady();
	const secretKey = await resolveSigningKey(env, endpoint.secretKey());

	const server = new P2PServer({
		log: new SyncLog(getDatabase()),
		secretKey,
		provider: {
			async getExport() {
				const { schema, hash, fields } = await projection();
				return { schema, hash, collections: [...fields.keys()] };
			},
			async readAll(collection) {
				const { service, fields } = await itemsService(projection, collection);
				if (!service) return [];
				return await service.readByQuery({ fields, limit: -1 });
			},
			async readOne(collection, key) {
				const { service, fields } = await itemsService(projection, collection);
				if (!service) return null;

				return await service.readOne(key as PrimaryKey, { fields }).catch((error) => {
					// A deleted item reads as forbidden
					if (isDirectusError(error, ErrorCode.Forbidden)) return null;
					throw error;
				});
			},
		},
		onError: (error) => logger.warn(error, 'P2P transport error'),
	});

	const alpn = (env['P2P_ALPN'] as string) ?? DEFAULT_P2P_ALPN;
	router.register(alpn, (connection) => server.handleConnection(connection));

	activeServer = server;
	registeredAlpn = alpn;

	// The sync log hooks (registered at startup) report every write; push the exported ones live
	stopBroadcasting = onSyncLogAppend((entry) => {
		void server.broadcast(entry);
	});

	logger.info(
		{ alpn, target, collections: [...(await projection()).fields.keys()], issuer: secretKey.public().toString() },
		'P2P community-node exporter listening on %s',
		alpn,
	);
}

/** Tear down the P2P exporter and unregister its ALPN from the shared router. */
export async function stopP2P(): Promise<void> {
	const server = activeServer;
	const alpn = registeredAlpn;

	stopBroadcasting?.();

	activeServer = undefined;
	registeredAlpn = undefined;
	stopBroadcasting = undefined;

	if (server === undefined) return;

	if (alpn !== undefined && irohConfigAvailable()) {
		try {
			const { router } = await irohReady();
			router.unregister(alpn);
		} catch {
			// Endpoint may already be shutting down
		}
	}

	await server.destroy();
}

/** An admin-level ItemsService for an exported collection, so rows are API-shaped like REST. */
async function itemsService(projection: () => Promise<P2PProjection>, collection: string) {
	const fields = (await projection()).fields.get(collection);
	if (!fields) return { service: null, fields: [] };

	const service = new ItemsService(collection, {
		knex: getDatabase(),
		schema: await getSchema(),
		accountability: null,
	});

	return { service, fields };
}

async function resolveSigningKey(env: ReturnType<typeof useEnv>, fallback: SecretKey): Promise<SecretKey> {
	const configured = env['P2P_SIGNING_KEY'];

	if (!configured) return fallback;

	const bytes = Buffer.from(String(configured), 'base64');

	if (bytes.length !== 32) {
		throw new Error(`P2P_SIGNING_KEY must be 32 base64-encoded bytes, got ${bytes.length}`);
	}

	const { SecretKey } = await import('@number0/iroh');
	return SecretKey.fromBytes(Array.from(bytes));
}
