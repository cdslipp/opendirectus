import { createPresence, type Member, type Presence, type Room } from '@directus/presence';
import * as auth from '$lib/auth';
import { DIRECTUS_URL } from '$lib/config';

/** The presence socket of the signed-in member; `null` for a guest, who has no WebSocket access */
let client: Presence | null = $state.raw(null);

/** Open the presence socket. Returns a function that closes it. */
export function connectPresence(): () => void {
	const presence = createPresence({
		url: DIRECTUS_URL,
		token: auth.accessToken,
		// A refused room stays empty, so say why.
		// eslint-disable-next-line no-console
		onError: (error) => console.warn(`Presence: ${error.message}`),
	});

	client = presence;

	return () => {
		client = null;
		presence.close();
	};
}

export type LiveRoom = {
	/** Everyone in the room, this tab included; empty for a guest or while offline */
	readonly members: Member[];
	focus(field: string): void;
	blur(): void;
};

/**
 * Be in a room for as long as the calling component lives, and in the next one when `item` changes.
 * `null` is the collection's own room, `undefined` no room. Does nothing for a guest.
 */
export function liveRoom(collection: string, item: () => string | null | undefined): LiveRoom {
	let members: Member[] = $state.raw([]);
	let room: Room | null = null;
	const key = $derived(item());

	$effect(() => {
		if (!client || key === undefined) return;

		const joined = client.room(collection, key);
		const unsubscribe = joined.subscribe((state) => (members = state.members));
		room = joined;

		return () => {
			room = null;
			unsubscribe();
			members = [];
		};
	});

	return {
		get members() {
			return members;
		},
		focus: (field) => room?.focus(field),
		blur: () => room?.blur(),
	};
}
