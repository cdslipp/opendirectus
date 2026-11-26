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

Server replies with a signed manifest of all configured `P2P_PUBLIC_COLLECTIONS`:

```json
{
	"type": "manifest",
	"version": 1,
	"generated_at": "2026-11-26T22:00:00.000Z",
	"collections": [{ "name": "articles", "primary_key": "id", "latest_seq": 42 }],
	"auth": { "alg": "ed25519", "issuer": "...", "sig": "..." }
}
```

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
  1. Server streams all `directus_p2p_log` entries for `collection` with `seq > since_seq` in ascending `seq` order:
     ```json
     {
     	"type": "delta",
     	"seq": 43,
     	"collection": "articles",
     	"action": "update",
     	"key": "1",
     	"item": { "id": "1", "title": "Updated" },
     	"timestamp": "2026-11-26T22:05:00.000Z",
     	"auth": { "alg": "ed25519", "issuer": "...", "sig": "..." }
     }
     ```
     For `action: "delete"`, `item` is `null`.
  2. Server sends `{ "type": "caught_up", "collection": "articles", "seq": 43 }`.
- **Live tail**: After `caught_up`, the connection remains subscribed to `collection` and receives new signed `delta`
  frames as writes happen on Directus.

### 3. Errors

If a client requests a collection not in `P2P_PUBLIC_COLLECTIONS` or sends a malformed message, the server sends:

```json
{ "type": "error", "code": "UNKNOWN_COLLECTION", "message": "Collection is not replicated" }
```

## Security & Trust Properties

- **Public-read Tier 2 only (v1)**: Only collections explicitly listed in `P2P_PUBLIC_COLLECTIONS` are exported. System
  tables (`directus_users`, `directus_sessions`, etc.) are never exposed.
- **No bus access**: Community nodes dial `directus/p2p/0` and are never added to `IROH_PEERS` or `directus/bus/0`.
- **Relay-safe**: Every `manifest`, `snapshot`, and `delta` carries an `auth` signature from the root key, so community
  nodes can safely relay deltas to each other in v2 without weakening trust.
