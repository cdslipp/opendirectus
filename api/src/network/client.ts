import type { Peer } from './config.js';

const TIMEOUT_MS = 10_000;

/** No answer from the peer, or one saying it can't serve right now: try again later. */
export class PeerUnreachableError extends Error {}

export interface PeerResponse {
	status: number;
	/** The parsed JSON body, `null` when there is none */
	body: any;
}

export type Query = Record<string, string | number | undefined>;

export interface PeerRequest {
	query?: Query;
	body?: unknown;
	headers?: Record<string, string>;
}

/** One HTTP request to a peer's API under the account this node holds there. */
export async function requestPeer(
	peer: Peer,
	method: string,
	path: string,
	{ query = {}, body, headers = {} }: PeerRequest = {},
): Promise<PeerResponse> {
	const url = new URL(peer.url + path);

	for (const [name, value] of Object.entries(query)) {
		if (value !== undefined) url.searchParams.set(name, String(value));
	}

	let response: Response;

	try {
		const init: RequestInit = {
			method,
			headers: { ...headers, Authorization: `Bearer ${peer.token}` },
			signal: AbortSignal.timeout(TIMEOUT_MS),
		};

		if (body !== undefined) {
			init.headers = { ...init.headers, 'Content-Type': 'application/json' };
			init.body = JSON.stringify(body);
		}

		response = await fetch(url, init);
	} catch (error) {
		throw new PeerUnreachableError(`Node "${peer.id}" at ${peer.url} is unreachable: ${(error as Error).message}`);
	}

	if ([502, 503, 504].includes(response.status)) {
		throw new PeerUnreachableError(`Node "${peer.id}" at ${peer.url} answered ${response.status}`);
	}

	const text = await response.text();

	return { status: response.status, body: text === '' ? null : JSON.parse(text) };
}

/** `GET` a peer's endpoint and return its `data`; any answer but a 2xx throws. */
export async function getFromPeer<T>(peer: Peer, path: string, query: Query = {}): Promise<T> {
	const { status, body } = await requestPeer(peer, 'GET', path, { query });

	if (status < 200 || status >= 300) {
		throw new PeerResponseError(peer, `GET ${path}`, status, body);
	}

	return body.data as T;
}

/** A peer answered, but not with a 2xx. */
export class PeerResponseError extends Error {
	constructor(
		peer: Peer,
		request: string,
		public status: number,
		public body: any,
	) {
		super(`${request} on node "${peer.id}" answered ${status}: ${JSON.stringify(body?.errors?.[0]?.message ?? body)}`);
	}
}
