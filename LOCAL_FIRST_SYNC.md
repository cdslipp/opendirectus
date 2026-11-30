# Local-first sync: one change index, two transports

How rows reach the local SQLite databases that [LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md) defines, and how local
writes get back. LOCAL_FIRST_SCHEMA.md decides **which columns exist**. This doc decides **which rows arrive, and
when**.

> **Status — 2026-11-29.** Steps 1–4 of [Order of work](#order-of-work) are built and verified end to end against a live
> API (`pnpm --filter @directus/local-first run e2e`): `directus_sync_log`, the p2p exporter on it,
> `GET /local-first/:target/changes` and `rows/:collection`, and the client's `migrate`, `pull`, `write` and `push`.

## The shape of it

```
                 every write to a synced collection
                                │  (items.create / update / delete action hooks)
                                ▼
                    directus_sync_log  (seq, collection, key, action)        ← a change INDEX, not data
                       │                                     │
       GET /local-first/:target/changes?since=N    directus/p2p/0 sync{since_seq}
       re-read rows under the USER's permissions    read rows (public tier), sign at serve time
                       │                                     │
                 SvelteKit app / PWA                Tauri admin app (community node)
                 OPFS SQLite, target "app"          native SQLite, target "admin"
```

Three rules make this simple and safe:

1. **The log is an index of what changed, never a copy of the data.** A row holds `seq`, `collection`, `key` and
   `action`, nothing else. The current value is read when it's served. A log can't leak a field, there's no payload to
   strip, and storage stays small.
2. **Rows are always read through `ItemsService`.** On REST that's under the requesting user's accountability, the same
   pattern Directus' WebSocket subscriptions use (`getPayload` re-fetches under the client's permissions). On p2p it's
   `accountability: null` for public collections. Either way values are API-shaped (booleans, CSV arrays, ISO dates), so
   the PWA and the Tauri node store identical values.
3. **State, not history.** A client asking for changes since `N` gets the _current_ state of every key that changed
   after `N`, once per key. Replicas converge without replaying every intermediate write.

## The change index: `directus_sync_log`

Replaces `directus_p2p_log` (our own migration, not upstream, so it can be renamed before anything ships).

| Column       | Type                 | Note                                       |
| ------------ | -------------------- | ------------------------------------------ |
| `seq`        | big increments (PK)  | global, monotonic; every cursor is a `seq` |
| `collection` | string               |                                            |
| `item_key`   | string               | primary key as a string                    |
| `action`     | `upsert` \| `delete` | create and update are both `upsert`        |
| `timestamp`  | timestamp            | for retention, not for ordering            |
| `origin`     | string, nullable     | id of the node that made the change        |

`origin` and the ownership table `directus_sync_rows` come from [NETWORK_NODES.md](./NETWORK_NODES.md): a local write is
logged with this node's id, a replicated one with the id of the node it came from. An entry from before `origin` existed
(`NULL`) is this node's. This node's id is the iroh `EndpointId` when `IROH_SECRET_KEY` is set, otherwise an id
generated once and kept in `directus_sync_node`.

- **What's logged:** every write to a collection that's in _any_ target's projection, i.e. has at least one field with a
  non-empty `sync`. The field flag is the opt-in, so there's no extra env var, and a vanilla instance with no synced
  fields logs nothing.
- **The index only covers changes, not existing rows.** A client that starts from nothing reads the rows themselves
  first (see [Initial sync](#initial-sync-get-local-firsttargetrowscollection) below), so the log never needs a row per
  existing item and no backfill exists.
- **Retention:** rows older than `SYNC_LOG_RETENTION` (default 30 days) may be deleted. A client whose cursor is below
  the oldest retained `seq` gets `cursor_expired` and redoes the initial sync.
- **Known gap (inherited):** the append runs in the action hook, after commit. A crash in between loses that index row.
  The fix is the same as before: write it inside the item transaction, or a manifest `epoch` that forces a resync.
  Accepted for v1.

## REST: `GET /local-first/:target/changes`

For the `app` target and any other client with a Directus token. Authenticated like every other endpoint.

```
GET /local-first/app/changes?since=1200&limit=500
```

```jsonc
{
	"data": {
		"schema_hash": "4987d0c9…", // the target's current LocalSchema hash
		"permissions_hash": "a1b2…", // hash of this user's read permissions on the target's collections
		"changes": [
			{
				"seq": 1201,
				"collection": "articles",
				"key": "…",
				"origin": "759fef4a…", // the node that made the change
				"owner": "759fef4a…", // the node that owns the row
				"action": "upsert",
				"item": { "id": "…", "title": "…" },
			},
			{
				"seq": 1204,
				"collection": "articles",
				"key": "…",
				"origin": "…",
				"owner": "…",
				"action": "delete",
				"item": null,
			},
		],
		"next": 1204, // cursor to send next time
		"more": false, // true: call again with since=next
	},
}
```

- `since` (optional, integer ≥ 0): the cursor from the last page's `next`. Without it, see Initial sync below.
- `limit` (optional, integer ≥ 1): keys per page, default 500, capped at 1000.
- `origin` (optional, a node id): only the changes that node made, so a peer node keeps one cursor per origin. Without
  `since` it returns that origin's head. Browsers leave it out and get every origin under one cursor.
- `origin` and `owner` on each change are node ids. A row with no recorded owner (one that existed before ownership, or
  was created here) is owned by this node.
- `next` is the last change's `seq`, or `since` unchanged when nothing changed.
- `permissions_hash` is the hex SHA-256 of the canonical JSON of the user's read permissions on the target's
  collections, or the constant `"admin"` for an admin.
- A target that doesn't match `TARGET_PATTERN` (`^[a-z][a-z0-9_-]{0,31}$`) is a 400. A valid target that no field syncs
  to has no collections: no changes, and the `schema_hash` of an empty schema.

How the server builds a page:

1. Read log rows with `seq > since` for the target's collections, ordered by `seq`. Keep the highest `seq` per key (rule
   3), and stop after `limit` keys.
2. Group upserts by collection. Read them with `ItemsService(collection, { accountability: req.accountability })`
   `.readMany(keys, { fields: ['*'] })`. `*` returns only the fields the user may read, so the projection is applied to
   what comes back, never requested field by field (an unreadable field would make Directus refuse the request).
3. A key the user can't read comes back missing. **Report it as a `delete`.** When a user loses access to a row, it
   leaves their device on the next pull, so revocation works on data already synced.
4. A projected field the user can't read is sent as `null`.

`permissions_hash` covers the other kind of revocation: a policy change that hides rows nobody wrote to. When it differs
from the hash the client stored, the client resyncs every collection in the target.

`schema_hash` is the target's current schema. The client regenerates nothing at runtime: it runs `migrate()` against the
schema it was built with. When the server's hash differs, `pull` **keeps syncing** and reports `schemaChanged: true`, so
the app can say an update is available. That's safe because rows are always stored through the client's own projection:

- The server only sends what this user may read, whatever either schema says, so a newer schema can't widen access.
- An additive change (a new field or collection) is ignored: unknown fields and collections are skipped, and they arrive
  with the next build, whose `migrate()` resyncs the tables it changes.
- A field the server dropped or stopped syncing is missing from the items, so it's stored as `NULL` locally until the
  next build drops the column.

In development the app's Vite plugin regenerates the schema as soon as the hash changes (see
[LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md#generated-output)), so a mismatch there lasts one reload.

**Existence leak, accepted:** in a collection the user can read, a `delete` for a row they never saw tells them that
some key changed. Keys are usually UUIDs and carry no data. If a collection's keys are sensitive (say, emails as primary
keys), don't sync it.

## Initial sync: `GET /local-first/:target/rows/:collection`

The change feed starts at a cursor, so existing rows are read separately:

1. `GET /local-first/app/changes` with no `since` returns no changes, just `next`, the current head `seq` (call it S).
2. Page every collection in the target through the rows endpoint, passing `next` back as `after` until `more` is
   `false`.
3. Pull changes since S.

```
GET /local-first/app/rows/articles?after=<cursor>&limit=500
```

```jsonc
{
	"data": {
		"items": [{ "id": "…", "title": "…" }], // the scanned rows the user may read
		"next": "q83v…", // opaque cursor, or null when nothing was scanned
		"more": true, // true: call again with after=next
	},
}
```

- `after` (optional): the `next` of the last page, unchanged. Anything that isn't a cursor the server issued for this
  target and collection is an `INVALID_QUERY` error (400).
- `limit` (optional): keys scanned per page, with the same default and cap as `changes`.
- `owner` (optional, a node id): only the rows that node owns (a row with no recorded owner is this node's), so a peer
  node syncs each owner's rows from that owner. `next` and `more` still follow every key scanned.
- A collection that isn't in the target's projection is an `INVALID_QUERY` error (400), so this reads nothing that isn't
  synced.

How the server builds a page:

1. A user with no read permission on the collection gets `{ "items": [], "next": null, "more": false }`, and nothing is
   scanned. Admins pass.
2. Select up to `limit` primary keys from the table, `WHERE pk > <the key in after> ORDER BY pk`, directly with knex.
3. Read those keys with `ItemsService(…).readMany(keys, { fields: ['*'] })` under the user's accountability. Rows they
   may not read are left out.
4. Keep the projected fields, with `null` for one the user can't read, as `changes` does.

`next` and `more` describe the keys **scanned**, not the items returned: a page can hold fewer than `limit` items, even
none, and paging still moves forward. A singleton needs nothing special: its table holds one row or none.

**The cursor is opaque** because the last key scanned can belong to a row the user can't read. It's that key, encrypted
and authenticated with AES-256-GCM under a key derived from the instance's `SECRET`, as base64url of IV, ciphertext and
tag. The target and collection are authenticated with it, and the key is padded, so the cursor's length doesn't hint at
it. Clients only send it back. Every instance behind a load balancer needs the same `SECRET`; after it changes, an old
cursor is a 400, and the next pull starts that collection again.

Why not `GET /items/:collection`:

- **Keyset paging** needs `filter[<pk>][_gt]`, and Directus refuses `_gt` on a uuid field (400 `INVALID_QUERY`). The
  database compares keys of every type.
- **Offset paging** is unsafe: a row deleted while paging shifts the later pages, and an unchanged row is skipped. No
  change is logged for it, so the client never gets it.

A write that lands during step 2 has `seq > S`, so step 3 delivers it, and applying it twice is harmless. That's the
same ordering argument as the `P2PServer` snapshot fix: read the cursor, _then_ the rows. Existing rows need no backfill
into the log, and retention can delete old log rows freely.

After paging a collection, the client also removes the local rows step 2 didn't return. A resync keeps old rows, and one
that was deleted or hidden before S would otherwise never leave the device.

## p2p: `directus/p2p/0` on the same index

The exporter keeps its wire format ([P2P_PROTOCOL.md](./P2P_PROTOCOL.md)) and swaps its storage:

- `latest_seq`, cursor catch-up and live deltas come from `directus_sync_log`, filtered to the exported collections
  (`P2P_PUBLIC_COLLECTIONS` ∩ target `P2P_SYNC_TARGET`).
- Each `delta` is **signed when it's sent**, over the current item. Signatures no longer need storing, and an instance
  without iroh still keeps the index for REST clients. A node that relays a delta relays its signature, so relaying
  stays safe.
- Catch-up sends current state per key (rule 3), the same as REST.
- The snapshot/subscribe ordering fixed in `P2PServer` (subscribe and buffer, read `latestSeq`, _then_ read rows)
  carries over unchanged.

## Client: `@directus/local-first` sync

The client side lives in the package next to `migrate()`, behind the same `SqlDriver`:

```ts
const db: SqlDriver = /* sqlite-wasm (OPFS) in the browser, tauri-plugin-sql, node:sqlite */;
await migrate(db, schema, hash); // from the generated schema.json

const sync = createSync({ db, schema, url: PUBLIC_DIRECTUS_URL, token: () => auth.token });
await sync.write('notes', 'create', crypto.randomUUID(), { title: 'Offline' }); // local row + _outbox entry
await sync.push(); // replay the outbox through the items API
await sync.pull(); // loop GET …/changes until more = false; upsert / delete rows; store cursor in _meta
// -> { initial, changes, deletes, resynced, schemaChanged }
```

- **Pull** applies a page in one transaction: upsert rows (`INSERT … ON CONFLICT DO UPDATE`), delete rows, then store
  `cursor` in `_meta`. A crash mid-page replays the page, which is harmless because changes are idempotent.
- **When to pull:** on start, on `visibilitychange`/`online`, and on an interval. A WebSocket "nudge" (`{ target, seq }`
  on the existing Directus WebSocket) can replace the interval later, without changing the pull itself. Push first, at
  the same moments and after a write.
- **Writes (outbox):** `write(collection, 'create' | 'update' | 'delete', key, values?)` changes the local row and
  appends to `_outbox` in one transaction. `values` are API-shaped and limited to projected fields: an unknown field
  throws, and the primary key is taken from `key`. `push()` replays the outbox in order through the normal REST API
  (`POST /items/:collection`, `PATCH` and `DELETE /items/:collection/:key`; a singleton is patched without a key), so
  Directus validation, permissions and hooks run exactly as for any client. It returns
  `{ sent, failed, pending, droppedFields }`.

  | Answer                       | The entry     | The push                                             |
  | ---------------------------- | ------------- | ---------------------------------------------------- |
  | 2xx                          | removed       | goes on; the next pull brings the server's version   |
  | 401, 408, 429, 5xx, no reply | stays pending | stops, so later writes keep their order; retry later |
  | any other 4xx                | marked failed | refetches the item to restore the local row, goes on |

  The refetch is `GET /items/:collection/:key?fields=*`. A 403 or 404 deletes the local row. If the item can't be
  fetched for now, the entry stays pending and the push stops. If a later write to the same item is pending, its local
  edit is left alone. `failed()` lists the failed entries for the app to show, and `discard(id)` removes one.

- **Offline creates need a uuid primary key.** The client picks the key, because the row has to exist locally before the
  server has seen it. `write` rejects a create when the primary key is an `integer` or `bigInteger` (the server's
  sequence owns those): use a uuid primary key for collections created offline. A string key the app chooses works too.
  Updates and deletes work with any key. A singleton can be updated, not created. A new local row gets the schema's
  literal defaults for the fields left out, so a `NOT NULL` field without one has to be in `values`.
- **Pull keeps local edits:** the initial sync and the change feed skip every key with a pending entry, deletes and the
  initial sync's cleanup included. Pushing the entry brings the row back in line, through the change index on success
  and through the refetch on failure. Failed entries protect nothing. `pull` and `push` of one `createSync` never
  overlap, so create one per database.
- **`_outbox`** `(id, collection, action, item_key, payload, status, error, created_at)` is created on first use.
  `migrate` never touches it.
- **Conflicts:** the server's last write wins, which is Directus' own behaviour for concurrent REST clients. The outbox
  replays writes in order. A field that left the schema since the write was queued is removed before replay and counted
  in `droppedFields`; a write to a collection that left the schema is marked failed. Field-level merge (CRDT) belongs to
  the signed-write tier in P2P_TRUST_LAYER.md, not here.

## Order of work

1. ✅ Rename `directus_p2p_log` → `directus_sync_log`, slim it to an index (`upsert`/`delete`, no payload, no
   signature), log every synced collection, and sign p2p deltas at serve time. P2P tests keep passing.
   (`api/src/local-first/{log,hooks}.ts`, migration `20261129A-add-sync-log`.)
2. ✅ `GET /local-first/:target/changes` with `permissions_hash`/`schema_hash`, plus tests for: a revoked row arriving
   as a delete, an unreadable field arriving as `null`, one entry per key, paging, and
   `GET /local-first/:target/rows/:collection` for the initial sync. (`api/src/local-first/{changes,rows}.ts`,
   `api/src/controllers/local-first.ts`.)
3. ✅ Client `createSync().pull()` against the endpoints, tested end to end with node:sqlite and a real API
   (`packages/local-first/e2e/run.sh`).
4. ✅ Outbox and flusher.
5. Later: WebSocket nudge, log retention and `cursor_expired`, compacting superseded rows.
