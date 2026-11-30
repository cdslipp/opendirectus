import type { Color } from '@directus/types';
import { isEqual } from 'lodash-es';
import { MISSED_BEATS } from '../types.js';

/** A collab member connected to another node, as this node's rooms report it */
export interface RemoteMember {
	/** Connection id, namespaced by node so it can't collide with a local one */
	connection: string;
	/** EndpointId of the node the member is on */
	node: string;
	user: string;
	name: string | null;
	color: Color;
	field: string | null;
}

/** Called with a room's remote members before and after a change */
export type RemoteChangeListener = (room: string, before: RemoteMember[], after: RemoteMember[]) => void;

interface PeerPresence {
	expiresAt: number;
	/** Members per room uid */
	rooms: Map<string, RemoteMember[]>;
}

/** How long a peer's last heartbeat stays valid: three missed beats, plus half a beat for jitter */
export const heartbeatTtl = (interval: number) => MISSED_BEATS * interval + interval / 2;

/**
 * Members other nodes reported, per (peer, room). Held in memory only: presence is ephemeral and
 * never goes into the collab KV store.
 */
export class RemoteMembers {
	private peers = new Map<string, PeerPresence>();
	private listeners = new Set<RemoteChangeListener>();

	/** Replace everything a peer reported, valid for `ttl` ms */
	set(node: string, rooms: Map<string, RemoteMember[]>, ttl: number, now = Date.now()): void {
		this.change(node, { expiresAt: now + ttl, rooms });
	}

	/** Forget a peer, for example when its connection closes */
	drop(node: string): void {
		this.change(node, undefined);
	}

	/** Drop every peer whose last heartbeat has run out */
	expire(now = Date.now()): void {
		for (const [node, presence] of [...this.peers]) {
			if (presence.expiresAt <= now) this.drop(node);
		}
	}

	forRoom(room: string): RemoteMember[] {
		return [...this.peers.values()].flatMap((presence) => presence.rooms.get(room) ?? []);
	}

	onChange(listener: RemoteChangeListener): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	clear(): void {
		for (const node of [...this.peers.keys()]) this.drop(node);
	}

	private change(node: string, next: PeerPresence | undefined): void {
		const rooms = new Set([...(this.peers.get(node)?.rooms.keys() ?? []), ...(next?.rooms.keys() ?? [])]);
		const before = new Map([...rooms].map((room) => [room, this.forRoom(room)]));

		if (next) this.peers.set(node, next);
		else this.peers.delete(node);

		for (const room of rooms) {
			const after = this.forRoom(room);

			if (isEqual(before.get(room), after)) continue;

			for (const listener of this.listeners) listener(room, before.get(room)!, after);
		}
	}
}

/** The node's remote members, merged into collab rooms by `room.ts` */
export const remoteMembers = new RemoteMembers();
