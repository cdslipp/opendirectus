import { ErrorCode, isDirectusError, ServiceUnavailableError } from '@directus/errors';
import type { Accountability, Item, SchemaOverview } from '@directus/types';
import { type Request, type RequestHandler, Router } from 'express';
import getDatabase from '../database/index.js';
import { nodeId, ownersOf } from '../local-first/node.js';
import { targetProjections } from '../local-first/read.js';
import { useLogger } from '../logger/index.js';
import { respond } from '../middleware/respond.js';
import { validateAccess } from '../permissions/modules/validate-access/validate-access.js';
import { ItemsService } from '../services/items.js';
import asyncHandler from '../utils/async-handler.js';
import { PeerUnreachableError } from './client.js';
import { networkPeers, networkTarget, type Peer } from './config.js';
import { enqueue, hasPending } from './outbox.js';
import {
	FORWARDED_NODE_HEADER,
	FORWARDED_USER_HEADER,
	type SendContext,
	type SendResult,
	sendWrite,
	type Write,
	type WriteAction,
} from './send.js';

export type ForwardResult = SendResult | { result: 'queued'; id: number };

/**
 * Send a write to the owner, or keep it in the outbox when the owner can't be reached, or when
 * earlier writes for it are still waiting there (they go first).
 */
export async function forwardWrite(peer: Peer, write: Write, context: SendContext): Promise<ForwardResult> {
	if (await hasPending(context.knex, peer.id)) return { result: 'queued', id: await enqueue(context.knex, write) };

	try {
		return await sendWrite(peer, write, context);
	} catch (error) {
		if (!(error instanceof PeerUnreachableError)) throw error;

		useLogger().info('%s; the write to %s/%s waits in the outbox', error.message, write.collection, write.key);
		return { result: 'queued', id: await enqueue(context.knex, write) };
	}
}

/** The fields nodes replicate, per collection. */
export async function replicatedFields(collection: string): Promise<string[] | undefined> {
	return (await targetProjections()).get(networkTarget())?.fields.get(collection);
}

/**
 * Routes in front of `/items` that forward a write to the node owning its row (NETWORK_NODES.md,
 * Ownership). They answer only for single-item writes to rows a configured peer owns, and hand
 * every other request on to the items controller unchanged (`next('route')`). Writes reaching
 * `ItemsService` another way (batches, GraphQL, flows) still get the ownership hook's 403.
 *
 * Forwarding happens here rather than in that filter hook because a filter can only change a
 * payload or throw: it can't stop a write and still answer with success.
 */
export function forwardingRouter(): Router {
	const router = Router();

	router.use(logForwarded);
	router.post('/:collection', forward('create'), respond);
	router.patch('/:collection/:pk', forward('update'), respond);
	router.delete('/:collection/:pk', forward('delete'), respond);

	return router;
}

/** The owner's side: say who a forwarded write came from. Permissions stay those of the account. */
const logForwarded: RequestHandler = (req, _res, next) => {
	const user = req.get(FORWARDED_USER_HEADER);
	const node = req.get(FORWARDED_NODE_HEADER);

	if (node !== undefined) {
		useLogger().info(
			{ node, user: user ?? null, account: req.accountability?.user ?? null },
			'Forwarded %s %s',
			req.method,
			req.originalUrl,
		);
	}

	next();
};

function forward(action: WriteAction): RequestHandler {
	return asyncHandler(async (req, res, next) => {
		const write = await ownedElsewhere(req, action);
		const peer = write && networkPeers().get(write.owner);

		// Not ours to forward: the items controller writes it, or the ownership hook refuses it
		if (!write || !peer) return next('route');

		const { schema, accountability } = req;
		const knex = getDatabase();

		await assertAllowed(write, accountability ?? null, schema);

		const result = await forwardWrite(peer, write, {
			knex,
			schema,
			self: await nodeId(),
			fields: replicatedFields,
		});

		if (result.result === 'queued') {
			res.status(202).json({ data: null, queued: { id: result.id, owner: write.owner } });
			return;
		}

		if (result.result === 'rejected') {
			if (result.status === 401) {
				throw new ServiceUnavailableError({
					service: 'network',
					reason: `Node "${write.owner}" refused this node's token`,
				});
			}

			res.status(result.status).json(result.body);
			return;
		}

		// Answered as the items controller would: the row as it is now here, under the caller's permissions
		if (action !== 'delete') {
			try {
				const service = new ItemsService(write.collection, { accountability, schema });
				res.locals['payload'] = { data: await service.readOne(write.key, req.sanitizedQuery) };
			} catch (error) {
				if (!isDirectusError(error, ErrorCode.Forbidden)) throw error;
			}
		}

		return next();
	});
}

/** The write in `req` when it targets one synced row another node owns. */
async function ownedElsewhere(req: Request, action: WriteAction): Promise<Write | undefined> {
	// Already forwarded once: whatever the owners say here, it's never sent on again
	if (req.get(FORWARDED_NODE_HEADER) !== undefined) return undefined;

	const collection = req.params['collection']!;
	const info = req.schema?.collections[collection];
	if (!info || !Object.values(info.fields).some((field) => field.sync.length > 0)) return undefined;

	const body = req.body as unknown;
	if (action !== 'delete' && (typeof body !== 'object' || body === null || Array.isArray(body))) return undefined;

	const key = action === 'create' ? (body as Item)[info.primary] : req.params['pk'];
	if (key === undefined || key === null) return undefined;

	const owner = (await ownersOf(getDatabase(), collection, [String(key)])).get(String(key));
	if (owner === undefined || owner === (await nodeId())) return undefined;

	return {
		owner,
		collection,
		action,
		key: String(key),
		payload: action === 'delete' ? null : (body as Item),
		user: req.accountability?.user ?? null,
	};
}

/** The writer's own permissions apply here first: the owner only sees this node's account. */
async function assertAllowed(write: Write, accountability: Accountability | null, schema: SchemaOverview) {
	if (accountability === null) return;

	await validateAccess(
		{
			accountability,
			action: write.action,
			collection: write.collection,
			...(write.action === 'create' ? {} : { primaryKeys: [write.key] }),
			...(write.payload ? { fields: Object.keys(write.payload) } : {}),
		},
		{ schema, knex: getDatabase() },
	);
}
