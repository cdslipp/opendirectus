import type { Color, PrimaryKey } from '@directus/types';

export const DEFAULT_PRESENCE_ALPN = 'directus/presence/0';
export const PRESENCE_PROTOCOL_VERSION = 1;

/** A remote member is dropped once this many heartbeats in a row haven't arrived */
export const MISSED_BEATS = 3;

/** One collab client connected to the sending node */
export interface PresenceMember {
	/** The client's connection id on the sending node */
	uid: string;
	user: string;
	name: string | null;
	color: Color;
	/** The field the client has focused, if any */
	field: string | null;
}

/** A collab room, keyed the way the collab protocol keys it, with the sender's local members */
export interface PresenceRoom {
	collection: string;
	item: PrimaryKey | null;
	version: string | null;
	members: PresenceMember[];
}

/**
 * Sent every `interval` ms on `directus/presence/0`. It is the sender's whole state: a room it
 * no longer lists has no members from that node.
 */
export interface PresenceHeartbeat {
	type: 'heartbeat';
	version: typeof PRESENCE_PROTOCOL_VERSION;
	interval: number;
	rooms: PresenceRoom[];
}
