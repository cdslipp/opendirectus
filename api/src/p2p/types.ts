import type { LocalSchema } from '@directus/local-first';

export const DEFAULT_P2P_ALPN = 'directus/p2p/0';
export const P2P_PROTOCOL_VERSION = 1;

/** Create and update are both `upsert`: a delta carries an item's current state. */
export type P2PAction = 'upsert' | 'delete';

export interface P2PAuth {
	alg: 'ed25519';
	issuer: string;
	sig: string;
}

export interface P2PCollectionMeta {
	name: string;
	primary_key: string;
	latest_seq: number;
}

export interface P2PHelloMessage {
	type: 'hello';
	version: number;
}

export interface P2PSyncMessage {
	type: 'sync';
	collection: string;
	since_seq: number;
}

export type P2PClientMessage = P2PHelloMessage | P2PSyncMessage;

export interface P2PManifestMessage {
	type: 'manifest';
	version: number;
	generated_at: string;
	/** The p2p target's local schema, restricted to the exported collections. */
	schema: LocalSchema;
	/** `hashSchema(schema)`: hex SHA-256 of its canonical JSON. */
	schema_hash: string;
	collections: P2PCollectionMeta[];
	auth: P2PAuth;
}

export interface P2PSnapshotMessage {
	type: 'snapshot';
	collection: string;
	seq: number;
	items: Record<string, unknown>[];
	auth: P2PAuth;
}

export interface P2PDeltaMessage {
	type: 'delta';
	seq: number;
	collection: string;
	action: P2PAction;
	key: string;
	item: Record<string, unknown> | null;
	timestamp: string;
	auth: P2PAuth;
}

export interface P2PCaughtUpMessage {
	type: 'caught_up';
	collection: string;
	seq: number;
}

export interface P2PErrorMessage {
	type: 'error';
	code: string;
	message: string;
}

export type P2PServerMessage =
	| P2PManifestMessage
	| P2PSnapshotMessage
	| P2PDeltaMessage
	| P2PCaughtUpMessage
	| P2PErrorMessage;
