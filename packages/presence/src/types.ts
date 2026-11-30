export type User = {
	id: string;
	/**
	 * First and last name, or the display name another node sent; else "Member" (also while the name is
	 * being fetched)
	 */
	name: string;
	/** One or two letters for a badge, from the first and last of the name, else "M" */
	initials: string;
};

/** One connection in a room. A user with two tabs open is two members. */
export type Member = {
	/** The connection id, unique per socket */
	uid: string;
	user: User;
	/** A CSS colour from `PRESENCE_COLORS` */
	color: string;
	/** The field this member is in, if any and if you may read it */
	focus: string | null;
	/** Whether this is your own connection */
	self: boolean;
};

export type RoomState = {
	/** Everyone in the room, yourself included; empty until the server has let you in */
	members: Member[];
};

export type Room = {
	/**
	 * Join the room and hear about its members, now and on every change. Returns the unsubscribe
	 * function; the room is left when its last subscriber unsubscribes.
	 */
	subscribe(listener: (state: RoomState) => void): () => void;
	/**
	 * Say you're in a field. Directus gives a field to one member at a time: while someone else has it,
	 * your focus is held back and claimed when they leave it.
	 */
	focus(field: string): void;
	/** Say you're in no field */
	blur(): void;
};

export type Presence = {
	/** The room of an item, or of a whole collection (`item: null`) */
	room(collection: string, item: string | number | null): Room;
	/** Leave every room and close the socket for good */
	close(): void;
};

/** An error Directus reported on the socket. It doesn't say which room it was about. */
export type PresenceError = {
	code: string;
	message: string;
	/** The action that was refused, such as `join` or `focus` */
	trigger?: string | undefined;
};

/** The parts of a `WebSocket` the client uses */
export type PresenceSocket = {
	send(data: string): void;
	close(): void;
	onopen: ((event: unknown) => void) | null;
	onmessage: ((event: { data: unknown }) => void) | null;
	onclose: ((event: unknown) => void) | null;
	onerror: ((event: unknown) => void) | null;
};

export type PresenceOptions = {
	/** The Directus URL, such as `https://cms.example.org`; the socket is its `/websocket` */
	url: string;
	/**
	 * An access token, or a function returning a current one. The function is asked again for every
	 * connection and when Directus says the token expired. `null` means signed out: no socket is opened.
	 */
	token: string | (() => string | null | Promise<string | null>);
	onError?: (error: PresenceError) => void;
	/** Defaults to the global `WebSocket` */
	WebSocket?: new (url: string) => PresenceSocket;
	/** Defaults to the global `fetch`; used to look up user names */
	fetch?: typeof fetch;
};
