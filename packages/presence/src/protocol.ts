/**
 * The messages of Directus' collaborative editing protocol that presence uses, restated here so the
 * package has no runtime dependencies. The tests check what the client sends against `@directus/types`.
 */
import type { PresenceColor } from './colors.js';

export type ClientMessage =
	| { type: 'auth'; access_token: string }
	| { type: 'pong' }
	| {
			type: 'collab';
			action: 'join';
			collection: string;
			item: string | number | null;
			version: null;
			color: PresenceColor | null;
	  }
	| { type: 'collab'; action: 'leave'; room: string }
	| { type: 'collab'; action: 'focus'; room: string; field: string | null };

/** A member as `init` and `join` describe one */
export type RoomUser = {
	user: string;
	connection: string;
	color: PresenceColor;
	/** Set when the member is on another node: that node's id */
	remote?: string;
	/** The display name that node chose for them, as their user id may mean nothing here */
	name?: string | null;
};

export type RoomMessage =
	| {
			type: 'collab';
			action: 'init';
			room: string;
			collection: string;
			item: string | number | null;
			version: string | null;
			/** Your own connection id */
			connection: string;
			/** Connection id to field */
			focuses: Record<string, string>;
			users: RoomUser[];
	  }
	| ({ type: 'collab'; action: 'join'; room: string } & RoomUser)
	| { type: 'collab'; action: 'leave'; room: string; connection: string }
	| { type: 'collab'; action: 'focus'; room: string; connection: string; field: string | null }
	| { type: 'collab'; action: 'delete'; room: string };

export type ServerMessage =
	| RoomMessage
	| { type: 'collab'; action: 'error'; code: string; message: string; trigger?: string }
	| { type: 'auth'; status: 'ok' }
	| { type: 'auth'; status: 'error'; error: { code: string; message: string } }
	| { type: 'ping' };
