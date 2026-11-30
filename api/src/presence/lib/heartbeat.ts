import { COLORS } from '@directus/types';
import { z } from 'zod';
import { encodeFrame } from '../../p2p/lib/framing.js';
import { PRESENCE_PROTOCOL_VERSION, type PresenceHeartbeat, type PresenceRoom } from '../types.js';

/** Upper bound on a sender's claimed interval, so a bad value can't keep its members around forever */
const MAX_INTERVAL_MS = 60_000;

const Heartbeat = z.object({
	type: z.literal('heartbeat'),
	version: z.literal(PRESENCE_PROTOCOL_VERSION),
	interval: z.number().int().positive().max(MAX_INTERVAL_MS),
	rooms: z.array(
		z.object({
			collection: z.string(),
			item: z.union([z.string(), z.number()]).nullable(),
			version: z.string().nullable(),
			members: z.array(
				z.object({
					uid: z.string(),
					user: z.string(),
					name: z.string().nullable(),
					color: z.enum(COLORS),
					field: z.string().nullable(),
				}),
			),
		}),
	),
});

/** A length-prefixed JSON frame carrying this node's rooms */
export function encodeHeartbeat(rooms: PresenceRoom[], interval: number): number[] {
	const heartbeat: PresenceHeartbeat = { type: 'heartbeat', version: PRESENCE_PROTOCOL_VERSION, interval, rooms };
	return encodeFrame(heartbeat);
}

/** Validate a decoded frame. Throws on anything that isn't a heartbeat of this protocol version */
export function decodeHeartbeat(message: unknown): PresenceHeartbeat {
	return Heartbeat.parse(message);
}
