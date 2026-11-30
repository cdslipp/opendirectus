# Network nodes: every org runs Directus, every node talks the same way

Each member org (a theatre company, say) runs this fork of Directus on an always-on Mac or PC, inside a Tauri app with
Directus as a sidecar. A larger instance in a datacentre aggregates everyone's shareable data. Nodes replicate to each
other directly over iroh. No node is special at the protocol level: the datacentre is simply the peer with the widest
read access.

> **Status — 2026-11-29.** Spec, building. Supersedes the read-only community node of
> [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md): a node now holds its own org's data and writes it. It builds on
> [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md) (the change index and its endpoints) and
> [LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md) (sync targets).

## The model in four rules

1. **Every row has one owner node.** The org that created it owns it, and only the owner accepts writes to it. Every
   other node holding the row has a read replica. Writes never conflict, because there is only ever one writer per row.
   That's what lets us skip CRDTs and locks: a lock needs someone to grant it, and in a network split both sides would
   grant it to themselves.
2. **Each node logs only what it originates.** `directus_sync_log` gains an `origin` column (the iroh `EndpointId` of
   the node that made the change). A node's own writes get its own id; rows it replicates in keep the owner's id and are
   never re-announced as its own. Peers track one cursor per origin ("seen A up to 120, B up to 45"), not one global
   cursor.
3. **What leaves a node is decided by sync targets and permissions, as today.** A peer pulls under the account it holds
   on this node, so it gets the rows and fields that account may read and nothing else. Collections whose fields never
   name a target that leaves the node, such as an org's chat, stay on that node for good.
4. **Presence is ephemeral and never logged.** Who is on a page or in a field travels between nodes as short-lived
   heartbeats. It's never stored as data.

## Roles

| Node       | Runs                                                       | Owns                                        | Reads from peers                             |
| ---------- | ---------------------------------------------------------- | ------------------------------------------- | -------------------------------------------- |
| Org node   | Tauri app, Directus sidecar, SQLite                        | the org's rows                              | what the org's account may read on each peer |
| Datacentre | Directus on a server, Postgres                             | network-wide rows (schema, shared listings) | everything shareable, from every org node    |
| Browser    | the SvelteKit app ([examples/theatre](./examples/theatre)) | nothing (outbox only)                       | its own node, over HTTPS and WebSocket       |

Browsers never speak iroh: they talk to their own node over the existing REST and WebSocket APIs, and nodes talk to each
other over iroh. A public site that must survive the datacentre going down needs an HTTP gateway that dials the mesh
(two small ones, hosted apart), or an org node exposed through a tunnel. That is still Decision 3 of
P2P_COMMUNITY_NODES.md.

## Ownership

- Ownership lives beside the data in a small system table, `directus_sync_rows (collection, item_key, owner)` keyed on
  `(collection, item_key)`, not in a column on user tables. No user collection needs an extra field, and the schema
  stays Directus' own.
- A row created on a node is owned by that node. A replicated row takes the owner from the change that brought it.
- A write to a row owned elsewhere is **forwarded** to the owner (step 2), applied there under the writer's own
  permissions, and comes back through normal replication. When the owner is unreachable, the write waits in the
  forwarding node's outbox, the same mechanism the browser client uses. It's never applied locally ahead of the owner.
- Handing a row to another owner is an explicit admin action, not something replication does. Co-owned rows (a
  co-production) are the one case for per-field last-writer-wins with a hybrid logical clock. It's deferred until a real
  case needs it.

## The event log, per origin

`directus_sync_log` (from LOCAL_FIRST_SYNC.md) gets one column, `origin`, and keeps its shape otherwise:
`(seq, collection, item_key, action, timestamp, origin)`.

- A local write appends with `origin = this node`.
- Applying a replicated change appends with the **owner's** origin and **does not** count as a local write. Hooks see it
  as replication (an accountability flag), so it isn't logged twice, re-broadcast, or bounced back to its sender.
- `GET /local-first/:target/changes?since=…` keeps working for browsers (one cursor over everything the node holds).
  Node-to-node pulls add `origin=<id>` to read one origin's changes with that origin's own cursor.

## Replication

A node pulls from each peer it's configured with (`NETWORK_PEERS`: peer EndpointIds plus the account token this node
holds there), for every origin that peer has seen, using the same `changes` and `rows` reads browsers use, under that
account's permissions. v1 is HTTP between nodes so it can be proven with local processes. v2 runs the same messages over
iroh on its own ALPN (`directus/sync/0`), generalising today's one-way `directus/p2p/0` export.

Applying a change on a replica writes the row through `ItemsService` with a replication accountability: Directus
validation and hooks run, but nothing is re-logged as a local write.

## Presence

Directus already has field-level presence for one instance: the collab WebSocket (`api/src/websocket/collab`). Rooms are
keyed on collection + item (a `null` item is a collection-level room, which is "who's on the shows page"). Each client
gets a colour, and focus is tracked per field and filtered by the viewer's permissions. Its room state lives in the
shared KV store, which only spans nodes with Redis. Over the iroh bus or between org nodes, each node sees only its own
users.

Presence extends it rather than replacing it:

- **Browser ↔ its node:** the existing collab protocol (`join`, `leave`, `focus`).
  [`@directus/presence`](./packages/presence) is a small browser client for it: room membership, focus, colours and
  initials as subscribable state. The app adds the field helper that reports focus and blur (the theatre example's
  `PresenceField`). Directus gives a field to one member at a time, and sends user ids only, so the client fetches names
  from `/users/:id` under the viewer's permissions.
- **Collection rooms** are one of two changes this makes to the server: upstream only joins `item: null` on a singleton.
  This fork also allows it on any collection the user has some read access to, for presence only: no pending changes,
  and saves and deletes of the collection's items leave the room alone.
- **Message order** is the other: a node handles each client's collab messages one at a time, so a focus, which waits on
  permission checks, can't be overtaken by the release sent after it and left stuck.
- **Node ↔ node:** a new iroh ALPN, `directus/presence/0`. Every few seconds each node sends its peers a heartbeat with
  its local members per room: user display name, colour and focused field. Nodes merge remote members into their rooms
  as remote clients, and a remote member that misses three heartbeats is dropped. Nothing is agreed or stored, so a
  split just means you briefly see fewer people.
- **Who learns what:** a node only sends presence for rooms whose item the peer may read, and the peer's room still
  filters focused fields per viewer, as today. Shared cursors and live text later ride the same channel.

## Order of work

1. ✅ Ownership plus per-origin log: `directus_sync_rows`, `origin` on the log, the replication accountability,
   per-origin `changes`. Built: `api/src/local-first/node.ts` (`nodeId()`: the iroh `EndpointId`, else an id generated
   once in `directus_sync_node`), `accountability.replication = { origin }` set by `replicationItemsService()` in
   `hooks.ts`, and one filter hook that refuses local writes to rows owned elsewhere (forwarding replaces it in step 2).
   Verified with unit tests and one local instance; the two-process test comes with step 2.
2. ⬜ Node-to-node replication over HTTP, with write forwarding to the owner. Two or three local instances.
3. ✅ Presence: `@directus/presence` against one node's collab WebSocket, used in the theatre example (initials on the
   shows page, coloured outlines and initials under focused fields).
4. ✅ Presence between nodes over `directus/presence/0`. `api/src/presence`, enabled with `PRESENCE_ENABLED`,
   `PRESENCE_PEERS` (EndpointIds or tickets; the allowlist) and `PRESENCE_INTERVAL` (ms, default 3000), on the shared
   iroh endpoint. Each node dials every peer and sends its heartbeat on that connection; a heartbeat is the sender's
   whole state, so a room it stops listing empties at once, and a silent peer is dropped after three missed beats or
   when its connection closes. Remote members show in collab rooms as `join`, `leave` and `focus` like local ones, with
   `remote` (the node id) and `name` set, and never enter the KV store. For now a node shares only rooms on collections
   with a synced field, with every peer alike; per-peer read checks wait for step 2. Two-node check:
   `node api/scripts/presence-harness.mjs`.
5. ⬜ Replication over iroh (`directus/sync/0`).
6. ⬜ The Tauri app with Directus as a sidecar; then a public read gateway; then per-field last-writer-wins for co-owned
   rows.
