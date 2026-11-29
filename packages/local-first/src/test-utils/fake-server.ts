type Item = Record<string, unknown> & { id: number | string };

export type FakeServer = {
	schemaHash: string;
	permissionsHash: string;
	/** Any other value than 200 fails every request */
	status: number;
	singletons: Set<string>;
	/** Path and query of every request, as sent */
	requests: string[];
	/** The `Authorization` header of every request */
	authorization: (string | null)[];
	/** Runs before a request is answered */
	onRequest: ((path: string) => void) | undefined;
	write(collection: string, item: Item): void;
	remove(collection: string, id: number | string): void;
	/** Revoke read access to an item, which logs nothing. */
	hide(collection: string, id: number | string): void;
	fetch: typeof fetch;
};

/**
 * An in-memory Directus that serves `/items/:collection` and `/local-first/:target/changes`
 * in the shapes of LOCAL_FIRST_SYNC.md. Every primary key is `id`.
 */
export function createFakeServer(schemaHash: string): FakeServer {
	const items = new Map<string, Map<string, Item>>();
	const log: { seq: number; collection: string; key: string }[] = [];
	const hidden = new Set<string>();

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

	function listItems(collection: string, query: URLSearchParams): Item | Item[] | { id: null } {
		const after = query.get('filter[id][_gt]');

		const rows = [...table(collection).keys()]
			.map((key) => read(collection, key))
			.filter((item): item is Item => item !== null && (after === null || Number(item.id) > Number(after)))
			.sort((a, b) => Number(a.id) - Number(b.id))
			.slice(0, Number(query.get('limit')));

		return server.singletons.has(collection) ? (rows[0] ?? { id: null }) : rows;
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
		singletons: new Set<string>(),
		requests: [],
		authorization: [],
		onRequest: undefined,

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
			server.requests.push(path);
			server.authorization.push(new Headers(init?.headers).get('Authorization'));
			server.onRequest?.(path);

			if (server.status !== 200) return new Response(null, { status: server.status });

			const collection = /\/items\/([^/]+)$/.exec(url.pathname)?.[1];

			const data =
				collection === undefined
					? listChanges(url.searchParams)
					: listItems(decodeURIComponent(collection), url.searchParams);

			return Response.json({ data });
		},
	};

	return server;
}
