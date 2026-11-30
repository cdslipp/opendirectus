import { PRESENCE_COLORS, type PresenceColor } from './colors.js';
import type { ClientMessage, RoomMessage, RoomUser, ServerMessage } from './protocol.js';
import type { Presence, PresenceOptions, PresenceSocket, Room, RoomState } from './types.js';
import { createUsers, toRemoteUser } from './users.js';

/** Reconnect delays double from the first to the last of these, in ms */
const MIN_DELAY = 1000;
const MAX_DELAY = 30_000;

type RoomMember = {
	user: string;
	color: PresenceColor;
	/** On another node */
	remote: boolean;
	/** The display name a remote member came with */
	name: string | null;
};

type RoomEntry = {
	collection: string;
	item: string | number | null;
	listeners: Set<(state: RoomState) => void>;
	/** The field this client is in, whether or not the server has it yet */
	wanted: string | null;
	/** A join is waiting for its `init` */
	joining: boolean;
	/** The server's id for the room, once joined; everything below belongs to that membership */
	id: string | null;
	connection: string | null;
	members: Map<string, RoomMember>;
	focuses: Map<string, string>;
	/** The focus the server was last told */
	sent: string | null;
};

/**
 * Presence over Directus' collaborative editing WebSocket: one socket, authenticated with an access
 * token, reconnected with backoff, with any number of rooms on it. See NETWORK_NODES.md.
 */
export function createPresence(options: PresenceOptions): Presence {
	const url = options.url.replace(/\/+$/, '');
	const socketUrl = `${url.replace(/^http/, 'ws')}/websocket`;

	const Socket =
		options.WebSocket ?? (globalThis as unknown as { WebSocket: NonNullable<typeof options.WebSocket> }).WebSocket;

	const request = options.fetch ?? ((input, init) => fetch(input, init));
	const token = async () => (typeof options.token === 'function' ? options.token() : options.token);

	const rooms = new Map<string, RoomEntry>();

	let socket: PresenceSocket | null = null;
	/** The socket got through its first authentication */
	let ready = false;
	/** False again while an expired token is being replaced */
	let authenticated = false;
	let connecting = false;
	let closed = false;
	let attempts = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The colour of the first room, asked for again so it stays the same across rooms and reconnects */
	let color: PresenceColor | null = null;

	const users = createUsers({
		url,
		token,
		fetch: request,
		onChange(id) {
			for (const room of rooms.values()) {
				if ([...room.members.values()].some((member) => member.user === id)) emit(room);
			}
		},
	});

	function send(message: ClientMessage): void {
		socket?.send(JSON.stringify(message));
	}

	async function connect(): Promise<void> {
		if (closed || connecting || socket) return;

		clearTimeout(timer);
		timer = undefined;
		connecting = true;

		try {
			const accessToken = await token();

			// Signed out: stay quiet until a room is subscribed to again.
			if (closed || !accessToken) return;

			const next = new Socket(socketUrl);
			socket = next;

			// Events of a socket that has been replaced or closed are ignored.
			next.onopen = () => {
				if (socket === next) send({ type: 'auth', access_token: accessToken });
			};

			next.onmessage = (event) => {
				if (socket === next) receive(String(event.data));
			};

			next.onclose = () => {
				if (socket === next) disconnected();
			};

			// A close event always follows.
			next.onerror = () => undefined;
		} catch {
			retry();
		} finally {
			connecting = false;
		}
	}

	function retry(): void {
		if (closed || timer !== undefined) return;

		const delay = Math.min(MIN_DELAY * 2 ** attempts, MAX_DELAY);
		attempts++;

		timer = setTimeout(() => {
			timer = undefined;
			void connect();
		}, delay);
	}

	function disconnected(): void {
		socket = null;
		ready = false;
		authenticated = false;

		for (const room of rooms.values()) {
			reset(room);
			room.joining = false;
			emit(room);
		}

		retry();
	}

	async function reauthenticate(): Promise<void> {
		const current = socket;
		authenticated = false;

		const accessToken = await token().catch(() => null);

		if (!current || socket !== current) return;

		if (accessToken) {
			send({ type: 'auth', access_token: accessToken });
		} else {
			current.close();
		}
	}

	function receive(data: string): void {
		let message: ServerMessage;

		try {
			message = JSON.parse(data) as ServerMessage;
		} catch {
			return;
		}

		if (message.type === 'ping') {
			// Directus closes sockets that don't answer.
			send({ type: 'pong' });
		} else if (message.type === 'auth') {
			if (message.status === 'ok') {
				ready = true;
				authenticated = true;

				let joined = false;

				for (const room of rooms.values()) {
					if (room.listeners.size === 0) continue;
					join(room);
					joined = true;
				}

				// With rooms to join, the connection only counts as good once one lets us in.
				if (!joined) attempts = 0;
			} else if (message.error.code === 'TOKEN_EXPIRED') {
				void reauthenticate();
			} else {
				socket?.close();
			}
		} else if (message.type === 'collab') {
			if (message.action === 'error') {
				// A refused join gets no `init`, and the error doesn't name it: let any pending one be tried again.
				if (message.trigger === 'join') {
					for (const room of rooms.values()) room.joining = false;
				}

				options.onError?.({ code: message.code, message: message.message, trigger: message.trigger });
			} else {
				update(message);
			}
		}
	}

	function update(message: RoomMessage): void {
		if (message.action === 'init') {
			attempts = 0;

			const room = rooms.get(key(message.collection, message.item));

			// Everyone unsubscribed while the join was on its way.
			if (!room || room.listeners.size === 0) {
				if (room) room.joining = false;
				send({ type: 'collab', action: 'leave', room: message.room });
				return;
			}

			room.joining = false;
			room.id = message.room;
			room.connection = message.connection;
			room.members = new Map(message.users.map((user) => [user.connection, toMember(user)]));
			room.focuses = new Map(Object.entries(message.focuses));
			room.sent = room.focuses.get(message.connection) ?? null;
			color ??= room.members.get(message.connection)?.color ?? null;

			for (const member of room.members.values()) lookUp(member);

			changed(room);
			return;
		}

		const room = [...rooms.values()].find((room) => room.id === message.room);

		if (!room) return;

		switch (message.action) {
			case 'join':
				room.members.set(message.connection, toMember(message));
				lookUp(room.members.get(message.connection)!);
				break;
			case 'leave':
				room.members.delete(message.connection);
				room.focuses.delete(message.connection);
				break;
			case 'focus':
				if (message.field === null) room.focuses.delete(message.connection);
				else room.focuses.set(message.connection, message.field);
				break;
			case 'delete':
				// The item is gone and Directus has closed its room.
				reset(room);
				break;
			default:
				// Saves and live values are none of presence's business.
				return;
		}

		changed(room);
	}

	/** Fetch a local member's name; a remote member's came with them */
	function lookUp(member: RoomMember): void {
		if (!member.remote) users.request(member.user);
	}

	function join(room: RoomEntry): void {
		if (!authenticated) return;

		room.joining = true;
		send({ type: 'collab', action: 'join', collection: room.collection, item: room.item, version: null, color });
	}

	function leave(room: RoomEntry): void {
		// Leaving needs no valid token. A join still on its way is left when its `init` arrives.
		if (ready && room.id !== null) send({ type: 'collab', action: 'leave', room: room.id });

		room.wanted = null;
		reset(room);
	}

	function reset(room: RoomEntry): void {
		room.id = null;
		room.connection = null;
		room.members = new Map();
		room.focuses = new Map();
		room.sent = null;
	}

	/**
	 * The wanted field, unless someone else on this node is in it. Directus only arbitrates between its own
	 * clients: giving way to a member on another node, who may give way in turn, would never settle.
	 */
	function ownFocus(room: RoomEntry): string | null {
		const taken = [...room.focuses].some(
			([uid, field]) => field === room.wanted && uid !== room.connection && !room.members.get(uid)?.remote,
		);

		return taken ? null : room.wanted;
	}

	/** Tell the server when the focus it should have differs from the one it was told */
	function syncFocus(room: RoomEntry): void {
		if (!authenticated || room.id === null) return;

		const field = ownFocus(room);

		if (field === room.sent) return;

		room.sent = field;
		send({ type: 'collab', action: 'focus', room: room.id, field });
	}

	function changed(room: RoomEntry): void {
		syncFocus(room);
		emit(room);
	}

	function snapshot(room: RoomEntry): RoomState {
		return {
			members: [...room.members].map(([uid, member]) => {
				const self = uid === room.connection;

				return {
					uid,
					user: member.remote ? toRemoteUser(member.user, member.name) : users.get(member.user),
					color: PRESENCE_COLORS[member.color],
					focus: self ? ownFocus(room) : (room.focuses.get(uid) ?? null),
					self,
				};
			}),
		};
	}

	function emit(room: RoomEntry): void {
		if (room.listeners.size === 0) return;

		const state = snapshot(room);

		for (const listener of room.listeners) listener(state);
	}

	function handle(room: RoomEntry): Room {
		return {
			subscribe(listener) {
				// Its own function, so the same listener can subscribe twice.
				const subscriber = (state: RoomState) => listener(state);
				const first = room.listeners.size === 0;
				room.listeners.add(subscriber);

				if (first && room.id === null && !room.joining) join(room);
				if (timer === undefined) void connect();

				subscriber(snapshot(room));

				return () => {
					if (room.listeners.delete(subscriber) && room.listeners.size === 0) leave(room);
				};
			},
			focus(field) {
				if (room.listeners.size === 0 || room.wanted === field) return;

				room.wanted = field;
				changed(room);
			},
			blur() {
				if (room.wanted === null) return;

				room.wanted = null;
				changed(room);
			},
		};
	}

	void connect();

	return {
		room(collection, item) {
			const id = key(collection, item);
			let room = rooms.get(id);

			if (!room) {
				room = {
					collection,
					item,
					listeners: new Set(),
					wanted: null,
					joining: false,
					id: null,
					connection: null,
					members: new Map(),
					focuses: new Map(),
					sent: null,
				};

				rooms.set(id, room);
			}

			return handle(room);
		},
		close() {
			if (closed) return;

			closed = true;
			clearTimeout(timer);

			const current = socket;
			socket = null;
			ready = false;
			authenticated = false;
			current?.close();

			for (const room of rooms.values()) {
				reset(room);
				emit(room);
				room.listeners.clear();
			}
		},
	};
}

function toMember({ user, color, remote, name }: RoomUser): RoomMember {
	return { user, color, remote: remote !== undefined, name: name ?? null };
}

/** Directus may send an item key back as a string or a number */
function key(collection: string, item: string | number | null): string {
	return JSON.stringify([collection, item === null ? null : String(item)]);
}
