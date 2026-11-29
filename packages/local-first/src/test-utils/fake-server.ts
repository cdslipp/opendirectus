type Item = Record<string, unknown> & { id: number | string };

export type FakeServer = {
	schemaHash: string;
	permissionsHash: string;
	/** Any other value than 200 fails every request */
	status: number;
	/** Path and query of every request, as sent */
	requests: string[];
	/** The `Authorization` header of every request */
	authorization: (string | null)[];
	/** Every request that is not a GET, with its JSON body */
	writes: { method: string; path: string; contentType: string | null; body: unknown }[];
	/** Fail single requests: the status to answer with, or `undefined` to serve the request */
	reject: ((method: string, path: string) => number | undefined) | undefined;
	/** Runs before a request is answered */
	onRequest: ((path: string) => void) | undefined;
	/** The stored item, whether or not the user may read it */
	item(collection: string, id: number | string): Item | undefined;
	write(collection: string, item: Item): void;
	remove(collection: string, id: number | string): void;
	/** Revoke read access to an item, which logs nothing. */
	hide(collection: string, id: number | string): void;
	fetch: typeof fetch;
};

/**
 * An in-memory Directus that serves `/items/:collection[/:key]` and `/local-first/:target`'s
 * `changes` and `rows/:collection` in the shapes of LOCAL_FIRST_SYNC.md. Every primary key is `id`.
 */
export function createFakeServer(schemaHash: string): FakeServer {
	const items = new Map<string, Map<string, Item>>();
	const log: { seq: number; collection: string; key: string }[] = [];
	const hidden = new Set<string>();
	/** What each rows cursor stands for. The client can't tell. */
	const cursors = new Map<string, { collection: string; id: number | string }>();

	function table(collection: string): Map<string, Item> {
		const rows = items.get(collection) ?? new Map<string, Item>();
		items.set(collection, rows);
		return rows;
	}

	function record(collection: string, key: string): void {
		log.push({ seq: log.length + 1, collection, key });
	}

	/** The item as the user may read it. */
	function read(collection: string, key: string): Item | null {
		return hidden.has(`${collection}/${key}`) ? null : (table(collection).get(key) ?? null);
	}

	/** Create, update or delete an item, answering the way Directus does. */
	function mutate(method: string, collection: string, key: string | undefined, body: Item): Response {
		if (method === 'POST') {
			if (table(collection).has(String(body.id))) return failure(400);

			server.write(collection, body);
			return Response.json({ data: body });
		}

		// A singleton is updated without a key.
		const current = key === undefined ? [...table(collection).values()][0] : read(collection, key);

		if (!current) return failure(403);

		if (method === 'DELETE') {
			server.remove(collection, current.id);
			return new Response(null, { status: 204 });
		}

		const item = { ...current, ...body, id: current.id };
		server.write(collection, item);
		return Response.json({ data: item });
	}

	/** Like the server, the cursor follows every key scanned, readable or not, and is opaque. */
	function listRows(collection: string, query: URLSearchParams): Response {
		const after = query.get('after');
		const from = after === null ? undefined : cursors.get(after);

		if (after !== null && from?.collection !== collection) return failure(400);

		const scanned = [...table(collection).values()]
			.map((item) => item.id)
			.filter((id) => from === undefined || compareIds(id, from.id) > 0)
			.sort(compareIds)
			.slice(0, Number(query.get('limit')));

		const items = scanned.map((id) => read(collection, String(id))).filter((item) => item !== null);
		const last = scanned.at(-1);
		let next: string | null = null;

		if (last !== undefined) {
			next = `cursor-${cursors.size + 1}`;
			cursors.set(next, { collection, id: last });
		}

		return Response.json({ data: { items, next, more: scanned.length === Number(query.get('limit')) } });
	}

	/** One entry per key, at its latest `seq`, with the current state of the item. */
	function listChanges(query: URLSearchParams) {
		const hashes = { schema_hash: server.schemaHash, permissions_hash: server.permissionsHash };
		const since = query.get('since');

		if (since === null) return { ...hashes, changes: [], next: log.length, more: false };

		const latest = new Map(
			log.filter((entry) => entry.seq > Number(since)).map((entry) => [`${entry.collection}/${entry.key}`, entry]),
		);

		const entries = [...latest.values()].sort((a, b) => a.seq - b.seq);

		const changes = entries.slice(0, Number(query.get('limit'))).map((entry) => {
			const item = read(entry.collection, entry.key);

			return { ...entry, action: item ? 'upsert' : 'delete', item };
		});

		return { ...hashes, changes, next: changes.at(-1)?.seq ?? Number(since), more: entries.length > changes.length };
	}

	const server: FakeServer = {
		schemaHash,
		permissionsHash: 'permissions-1',
		status: 200,
		requests: [],
		authorization: [],
		writes: [],
		reject: undefined,
		onRequest: undefined,

		item(collection, id) {
			return table(collection).get(String(id));
		},

		write(collection, item) {
			table(collection).set(String(item.id), item);
			record(collection, String(item.id));
		},

		remove(collection, id) {
			table(collection).delete(String(id));
			record(collection, String(id));
		},

		hide(collection, id) {
			hidden.add(`${collection}/${id}`);
		},

		async fetch(input, init) {
			const url = new URL(String(input));
			const path = `${url.pathname}${url.search}`;
			const method = init?.method ?? 'GET';
			const headers = new Headers(init?.headers);
			const body = init?.body ? (JSON.parse(String(init.body)) as Item) : undefined;
			server.requests.push(path);
			server.authorization.push(headers.get('Authorization'));
			if (method !== 'GET') server.writes.push({ method, path, contentType: headers.get('Content-Type'), body });
			server.onRequest?.(path);

			if (server.status !== 200) return new Response(null, { status: server.status });

			const rejected = server.reject?.(method, path);

			if (rejected !== undefined) return failure(rejected);

			const rows = /\/local-first\/[^/]+\/rows\/([^/]+)$/.exec(url.pathname);

			if (rows) return listRows(decodeURIComponent(rows[1]!), url.searchParams);

			const match = /\/items\/([^/]+)(?:\/([^/]+))?$/.exec(url.pathname);

			if (!match) return Response.json({ data: listChanges(url.searchParams) });

			const collection = decodeURIComponent(match[1]!);
			const key = match[2] === undefined ? undefined : decodeURIComponent(match[2]);

			if (method !== 'GET') return mutate(method, collection, key, body as Item);
			// The client lists rows through the rows endpoint only.
			if (key === undefined) return failure(404);

			const item = read(collection, key);

			return item ? Response.json({ data: item }) : failure(403);
		},
	};

	return server;
}

function failure(status: number): Response {
	return Response.json({ errors: [{ message: `Rejected with status ${status}` }] }, { status });
}

/** Numbers by value, anything else by code unit. */
function compareIds(a: number | string, b: number | string): number {
	if (typeof a === 'number') return a - Number(b);

	return Number(a > String(b)) - Number(a < String(b));
}
