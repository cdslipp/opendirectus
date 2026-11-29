# `directus/p2p/0` — Replication Protocol Specification

Wire protocol spoken between the **Primary Directus** instance(s) and **Tauri Community Nodes** (and peer-to-peer
between community nodes) over iroh QUIC.

> Companion to [IROH_P2P.md](./IROH_P2P.md), [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md), and
> [P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md). This spec is owned by this repository so the TypeScript exporter
> (`api/src/p2p/`) and the Rust community-node crate stay wire-compatible.

## Transport & Framing

- **ALPN**: `directus/p2p/0` (configurable via `P2P_ALPN`). Never shares an ALPN with the infra bus (`directus/bus/0`).
- **Stream**: Client (community node) dials the server (Directus primary) and opens **one bidirectional QUIC stream**
  (`openBi()`).
- **Framing**: Every message on the stream is length-prefixed:
  ```
  [4-byte big-endian uint32 length][UTF-8 JSON payload]
  ```
- **Max frame size**: `64 MiB` (`67_108_864` bytes). Receivers MUST close the connection if `length === 0` or
  `length > MAX_FRAME_BYTES`.

## Signature Envelope

Every authoritative payload (`manifest`, `snapshot`, `delta`) is signed by the Directus root signing key so a community
node can verify data **without trusting the peer that relayed it**.

```jsonc
{
	"alg": "ed25519", // v1: "ed25519"; future: "hybrid-ed25519-mldsa65"
	"issuer": "<base32 EndpointId of root signing key>",
	"sig": "<base64 64-byte Ed25519 signature>",
}
```

### Canonical Signing Input

To guarantee identical bytes across TypeScript and Rust:

1. Construct the payload object **without** the `auth` field.
2. Serialize to UTF-8 JSON with **recursively sorted object keys** and no extra whitespace (`canonicalJson(payload)`).
3. Prefix with the domain separator `"directus/p2p/0:"` (UTF-8 bytes) before signing/verifying.

## Message Flow

### 1. Handshake (`hello` → `manifest`)

Client sends:

```json
{ "type": "hello", "version": 1 }
```

Server replies with a signed manifest of the **exported collections**:
`P2P_PUBLIC_COLLECTIONS ∩ collections in the p2p target`. The target is `P2P_SYNC_TARGET` (default `admin`); see
[LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md#decentralized-the-schema-travels-with-the-data).

```jsonc
{
	"type": "manifest",
	"version": 1,
	"generated_at": "2026-11-26T22:00:00.000Z",
	"schema": { "version": 1, "target": "admin", "collections": [ … ] }, // LocalSchema
	"schema_hash": "3f2a…",
	"collections": [{ "name": "articles", "primary_key": "id", "latest_seq": 42 }],
	"auth": { "alg": "ed25519", "issuer": "...", "sig": "..." },
}
```

- `schema` is the `LocalSchema` from `@directus/local-first`'s `projectSchema` for the target, restricted to the
  exported collections. A node creates and migrates its local tables from it.
- `schema_hash` is `hashSchema(schema)`: the hex SHA-256 of `canonicalJson(schema)`. A node stores the hash it built its
  tables from and migrates when it changes.
- Both are covered by `auth`, like the rest of the manifest, so a schema relayed through another node is still genuine.
- A public collection with no fields synced to the target is not exported, and the server logs a warning.

### 2. Collection Sync (`sync` → `snapshot` | `delta`_ → `caught_up` → live `delta`_)

Client requests sync for each collection it wants to replicate:

```json
{ "type": "sync", "collection": "articles", "since_seq": 0 }
```

- If `since_seq === 0` (initial sync):
  1. Server sends a signed `snapshot` containing all current rows and the `seq` high-water mark:
     ```json
     {
     	"type": "snapshot",
     	"collection": "articles",
     	"seq": 42,
     	"items": [{ "id": "1", "title": "Hello" }],
     	"auth": { "alg": "ed25519", "issuer": "...", "sig": "..." }
     }
     ```
  2. Server sends `{ "type": "caught_up", "collection": "articles", "seq": 42 }`.
- If `since_seq > 0` (cursor catch-up after sleep/restart):
  1. Server sends one `delta` per key of `collection` that changed after `since_seq`, carrying the key's **current
     state** and its highest `seq`, in ascending `seq` order (state, not history; the change index is
     `directus_sync_log`, see [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md)):
     ```json
     {
     	"type": "delta",
     	"seq": 43,
     	"collection": "articles",
     	"action": "upsert",
     	"key": "1",
     	"item": { "id": "1", "title": "Updated" },
     	"timestamp": "2026-11-26T22:05:00.000Z",
     	"auth": { "alg": "ed25519", "issuer": "...", "sig": "..." }
     }
     ```
     `action` is `upsert` (create and update alike: insert or replace the row with `item`) or `delete` (`item` is
     `null`). An item that is gone or no longer readable when the delta is served is sent as a `delete`.
  2. Server sends `{ "type": "caught_up", "collection": "articles", "seq": 43 }`.
- **Live tail**: After `caught_up`, the connection remains subscribed to `collection` and receives new signed `delta`
  frames as writes happen on Directus. A delta may also arrive just after `caught_up` for a write made during catch-up;
  deltas are idempotent, so a node applies every delta it receives and keeps the highest `seq` as its cursor.
- Deltas are built and **signed when they're sent**, over the item as it is then; nothing signed is stored. `timestamp`
  is when the change was logged.

### Item shape

Snapshot `items` and delta `item`s carry **only the projected fields** of `manifest.schema` (the primary key plus the
fields synced to the target), with values shaped as the Directus REST API returns them. A receiver MUST ignore fields it
doesn't know, so a field added on the server never breaks an older node. Items are read when they're served, so they
always have the current schema's shape.

### 3. Errors

If a client requests a collection that is not exported (not in `P2P_PUBLIC_COLLECTIONS`, or with no fields in the
target) or sends a malformed message, the server sends:

```json
{ "type": "error", "code": "UNKNOWN_COLLECTION", "message": "Collection is not replicated" }
```

## Security & Trust Properties

- **Public-read Tier 2 only (v1)**: Only collections explicitly listed in `P2P_PUBLIC_COLLECTIONS` are exported, and
  only their fields synced to the target. System tables (`directus_users`, `directus_sessions`, etc.) and `hash` fields
  are never exposed.
- **No bus access**: Community nodes dial `directus/p2p/0` and are never added to `IROH_PEERS` or `directus/bus/0`.
- **Relay-safe**: Every `manifest`, `snapshot`, and `delta` carries an `auth` signature from the root key, so community
  nodes can safely relay deltas to each other in v2 without weakening trust.
