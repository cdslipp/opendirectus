# Iroh P2P Integration Plan

Replacing the Redis pub/sub message bus with an [iroh](https://iroh.computer) QUIC-based p2p transport, enabling
Directus nodes to communicate without a central broker — and, optionally, turning a Directus instance into the trust
anchor and superpeer for a decentralized data layer.

> Companion docs: [P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md) (how peers authorize writes offline) and
> [AUTH_NATIVE.md](./AUTH_NATIVE.md) (native passkey / magic-link login, the on-ramp that mints device capabilities).
> [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md) (2026-09-29) revises tier 2 below: the Tauri desktop app is an
> org-run community node (a self-hosted superpeer), not a per-user client.
> [LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md) (2026-11-28): how every client's local SQLite schema is generated
> from Directus field metadata (`directus_fields.sync`) and carried in the signed p2p manifest.

> **Status — 2026-09-29.** **Phase 1 is implemented and verified through rung 3.** `BusIroh` carries real Directus
> traffic between nodes with no Redis, and schema and permission changes propagate correctly between them. See
> [IROH_BUS_WIRING.md → Results](./IROH_BUS_WIRING.md#results) for what was built and how it was tested, and
> [Production readiness](./IROH_BUS_WIRING.md#production-readiness) for what a multi-node deployment still has to
> provide itself (a shared database, no response cache). Phases 2–5 and the P2P data layer are still design only.
>
> _History:_ on 2026-08-25 the shipped iroh Node bindings were inspected and found **not to provide gossip or blobs**
> (see [Verified against the shipped bindings](#verified-against-the-shipped-bindings)), so Phase 1 became a direct QUIC
> mesh rather than a gossip swarm. That simplified the design and removed three documented constraints.

## Why

The default Directus clustering model requires Redis as a shared message broker. Every node must connect to the same
Redis instance for realtime events to propagate between nodes and reach WebSocket subscribers. This creates a
centralized dependency that conflicts with a self-hosted, decentralized deployment model.

Iroh provides NAT-traversal and direct peer-to-peer QUIC connections between endpoints identified by Ed25519 public
keys, which maps cleanly onto Directus's existing `Bus` interface. Nodes find each other through an iroh relay and then
establish direct connections wherever the network allows. (Earlier drafts of this plan assumed iroh's gossip protocol;
the shipped Node bindings do not expose it, and a direct mesh turns out to be the better fit anyway — see below.)

Beyond the transport, an **opt-in** P2P data layer lets a specific instance act as a certificate authority and always-on
superpeer so that apps keep working — read-only, then read-write — even when that instance is offline. That layer is
gated entirely behind environment variables; a vanilla Directus instance is unaffected.

## Verified against the shipped bindings

`@number0/iroh@1.1.0` was downloaded and its `index.d.ts` and Rust sources inspected on 2026-08-25. **What it actually
ships is the core endpoint only** — `endpoint.rs`, `key.rs`, `net.rs`, `path.rs`, `relay.rs`, `services.rs`,
`ticket.rs`, `watch.rs`. There is no `gossip.rs`, no `blobs.rs`, no `docs.rs`, and zero occurrences of "gossip", "blob",
or "broadcast" anywhere in the type definitions.

Available API surface (the parts that matter here):

| Symbol                                                          | Use                                                             |
| --------------------------------------------------------------- | --------------------------------------------------------------- |
| `Endpoint.bind(opts, relayMode)` / `Endpoint.builder()`         | create the local endpoint                                       |
| `endpoint.connect(addr, alpn)` / `endpoint.acceptNext()`        | dial / accept QUIC connections                                  |
| `Connection.remoteId(): EndpointId`                             | **authenticated** remote public key — the ACL enforcement point |
| `Connection.openBi()/acceptBi()/openUni()/acceptUni()`          | arbitrary-length QUIC streams                                   |
| `Incoming.accept()` / `.refuse()`                               | gate a connection before the handshake completes                |
| `SecretKey.generate()/.sign()/.public()`, `EndpointId.verify()` | Ed25519 sign/verify, no extra dependency                        |
| `RelayMode.defaultMode()/.custom()/.disabled()`, `RelayMap`     | relay selection                                                 |
| `EndpointTicket`                                                | serializable "how to reach me" blob                             |

Platform targets: prebuilt native binaries for `linux-{x64,arm64,arm}`, `darwin-arm64`, `win32-{x64,arm64}`, **and
`android-{arm64,arm-eabi}`**. There is **no wasm or browser build** — `package.json` declares no `browser` field.

### Consequences

**Phase 1 becomes a direct QUIC mesh, not a gossip swarm.** For a handful of trusted, allowlisted infra nodes this is
strictly simpler and better: `publish` writes a framed message to each connected peer, `subscribe` is a local handler
map plus a read loop per connection. Three previously-documented constraints disappear outright:

| Old constraint                                                                        | Status                                                       |
| ------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| 4KiB gossip message limit vs. full-schema publish (`get-schema.ts:111`)               | **Gone** — QUIC streams are arbitrary length                 |
| ML-DSA-65 signatures (~3.3KB) can't ride gossip; needed blob-hash indirection         | **Gone** — same reason                                       |
| Topic IDs are `sha256(channel)` and therefore guessable; HyParView talks to strangers | **Gone** — no topic to join; we only talk to peers we dialed |

**The ACL is now trivial and correct.** `Connection.remoteId()` returns the cryptographically authenticated remote
public key, so the Phase 2 correction ("trust must be enforced at the endpoint level") is a direct API call rather than
a design problem.

**Phase 5 (iroh-blobs storage driver) is blocked** in Node — see Phase 5 below.

**Browsers cannot speak iroh** — see the client tiers below.

## Architecture Overview

```
┌──────────────────────────────────────────────────────────────┐
│  Trusted infra — operated by the project owner               │
│                                                              │
│  ┌──────────────┐   ┌──────────────┐   ┌──────────────┐      │
│  │  Directus    │   │  Directus    │   │  SQL DB      │      │
│  │  API (rw)    │◄─►│  API (ro)    │   │  (writer)    │      │
│  └──────┬───────┘   └──────┬───────┘   └──────────────┘      │
│         └─ BusIroh: direct QUIC mesh, ALPN directus/bus/0 ─┘  │
│            allowlisted by EndpointId — no gossip, no topics   │
└───────┬───────────────────────────────┬──────────────────────┘
        │ REST / WS                     │ capability certs (Directus = CA)
        │                               │ + P2P data layer, ALPN directus/p2p/0
┌───────▼────────┐          ┌───────────▼────────┐   ┌──────────────────┐
│ Admin SPA      │          │ Tauri desktop app  │◄─►│ Mobile app       │
│ (browser)      │          │ (iroh peer)        │   │ (iroh peer)      │
│ ONLINE ONLY    │          │ survives outage    │   │ survives outage  │
│ no iroh        │          └────────────────────┘   └──────────────────┘
└────────────────┘

           ┌────────────────────────────────────────┐
           │ iroh relays — hosted SEPARATELY from   │
           │ Directus (or n0's public relays).      │
           │ NAT traversal only; ciphertext only.   │
           └────────────────────────────────────────┘
```

**Single-writer model**: only the master node writes to SQL. Peer nodes receive bus events, re-fetch the affected items
from their own DB replica under each connected client's permissions, and push to local WebSocket subscribers.

### Three tiers of participant — a hard line between them

**1. Infra nodes (Directus API servers).** Trusted, operated by the project owner. These and only these speak the
**bus** (ALPN `directus/bus/0`). The bus carries far more than realtime item events: server logs, collaborative-editing
operations including field values, extension reload signals, full schema payloads, cache invalidation. A user-run device
must **never** join it — it would receive all of that regardless of the user's permissions. Membership is an explicit
`EndpointId` allowlist enforced in the accept handler.

**2. Client apps (Tauri desktop + mobile) — the self-healing layer.** These are the peers that keep working when
Directus is down. They speak the **P2P data layer** (ALPN `directus/p2p/0`), never the bus, and are authorized
cryptographically by capability certificate rather than by membership in any allowlist — see
[P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md). Tauri is the decided desktop target; mobile uses iroh's native bindings
(official `android-*` binaries ship in `@number0/iroh`; a React Native wrapper exists but is third-party and unproven).

> **Revised 2026-09-29.** The Tauri desktop app is now a **community node**, meaning an org-run background superpeer
> that replicates shareable data and serves reads when Directus is down, rather than a per-user client. End users stay
> on the web. See [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md).

**3. The Directus admin SPA (browser) — online-only, by decision.** `app/` is a browser Vue SPA and browsers cannot load
iroh (no wasm build). **It is not required to work offline.** It talks REST/WebSocket to a Directus server like any
normal client, and when the servers are down, the admin UI is down. That is an accepted, deliberate limitation: the
offline-survivable surface is the client apps in tier 2, not the CMS admin panel.

This three-way split is what makes the whole design tractable. The bus stays a small trusted mesh with no crypto policy
of its own; the interesting P2P work is confined to tier 2, where every participant is a native app that can hold a
private key and run real verification.

**The P2P data layer is opt-in per instance.** Everything from Phase 1–5 (the transport swap, relay, blob storage) is
standard infra clustering. The user-facing decentralized data layer is a separate, env-gated capability — see
[P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md).

## How the Existing Bus Works

Understanding the current system is essential before modifying it.

### Event flow for a write

1. A REST or GraphQL write hits the master node
2. The service layer writes to the DB, then calls `emitter.emitAction('items.update', data)`
3. `api/src/websocket/controllers/hooks.ts` has registered `emitter.onAction()` listeners for every collection event
4. Each listener calls `messenger.publish('websocket.event', event)` — where `messenger` is the `Bus`
5. The bus delivers the message to all nodes
6. Each node's `SubscribeHandler` (`api/src/websocket/handlers/subscribe.ts`) receives it via
   `messenger.subscribe('websocket.event', handler)`
7. `dispatch()` iterates local WebSocket subscriptions and calls
   `getPayload(subscription, client.accountability, schema, event)`
8. `getPayload` re-fetches from DB using the client's own permissions — empty result = no push

### The Bus interface (the only contract that matters)

```typescript
// packages/memory/src/bus/types/class.ts
interface Bus {
	publish<T>(channel: string, payload: T): Promise<void>;
	subscribe<T>(channel: string, callback: MessageHandler<T>): Promise<void>;
	unsubscribe<T>(channel: string, callback: MessageHandler<T>): Promise<void>;
}
```

The Redis implementation (`BusRedis`) and the local implementation (`BusLocal`) both satisfy this interface. `BusIroh`
will be a third implementation.

**Caveat — the transport swap alone is not enough.** Several subsystems gate their _distributed_ behavior on
`redisConfigAvailable()`, not on "a distributed bus exists":

- `api/src/cache.ts:41` — the `schemaChanged` bus subscription (cache auto-purge across nodes) is skipped entirely
  without Redis → peer nodes serve stale caches after schema changes.
- `api/src/permissions/cache.ts:6` and `api/src/utils/store.ts:20` — permission/KV caches fall back to local-only →
  **peer nodes keep stale permissions** after a permission change on the master, until TTL expiry.
- `api/src/lock/lib/use-lock.ts:17` and `api/src/telemetry/counter/use-counters.ts:17` — degrade silently to in-process
  implementations.

These checks need to be generalized to something like `isDistributedSetup()` (Redis _or_ iroh bus configured), or the
staleness must be explicitly accepted and TTL-bounded. The permission-cache one is a correctness issue, not a
nice-to-have.

> **Correction (2026-09-14).** A flat `isDistributedSetup()` gate only works for `cache.ts` — the other two want a
> shared _key-value store_, which iroh does not provide, and `CacheMulti` hardcodes a Redis bus internally. The
> corrected plan is [IROH_BUS_WIRING.md](./IROH_BUS_WIRING.md) step 6.

### What else rides the bus

The bus is not just `websocket.event`. Verified channels in `api/src`:

| Channel           | Source                                                 | Content                                                            |
| ----------------- | ------------------------------------------------------ | ------------------------------------------------------------------ |
| `websocket.event` | `websocket/controllers/hooks.ts`                       | item event skeletons (collection, action, keys, raw write payload) |
| `logs`            | `logger/logs-stream.ts`                                | live server logs (sensitive)                                       |
| `COLLAB_BUS`      | `websocket/collab/messenger.ts`                        | collaborative editing ops, incl. field values                      |
| `schemaChanged`   | `cache.ts`, `services/graphql/schema-cache.ts`         | cache invalidation                                                 |
| per-machine keys  | `extensions/lib/sync/sync.ts`, `extensions/manager.ts` | extension sync/reload coordination                                 |
| schema exchange   | `utils/get-schema.ts:111`                              | **the entire schema object**                                       |

This is why the infra-vs-user-device line above is hard, and why message size limits matter (see Known Constraints).

### Permissions are not the bus's concern

The bus carries a notification skeleton only:

```typescript
{ collection: 'articles', action: 'update', keys: [42], payload: { title: '...' } }
```

The `payload` here is the raw write input — not what gets sent to WebSocket clients. `getPayload()` always re-fetches
from the DB using the connected client's `accountability`. If the client lacks permission to see the item, `readMany()`
returns `[]` and the event is silently dropped. `BusIroh` requires no permission logic.

## Implementation Plan

### Phase 1 — BusIroh (the transport swap)

**New file: `packages/memory/src/bus/lib/iroh.ts`**

A direct QUIC mesh. Every node dials every other allowlisted node on ALPN `directus/bus/0` and keeps the connection
open. `publish` writes a framed message to each live peer; `subscribe`/`unsubscribe` manage a purely local handler map
exactly as `BusLocal` does. There are no topics, no swarm membership, and no message-size ceiling.

```typescript
import type { Bus, MessageHandler } from '../types/class.js';

export interface BusConfigIroh {
	type: 'iroh';
	secretKey: Uint8Array; // 32-byte Ed25519 seed; this node's persistent identity
	peers: string[]; // base32 EndpointIds of allowlisted infra nodes
	relayUrls?: string[]; // omit to use n0's default relays
	namespace?: string; // ALPN suffix, default 'directus/bus/0'
	compression?: boolean; // reuse BusRedis semantics
	compressionMinSize?: number; // default 1000
}

export class BusIroh implements Bus {
	// local dispatch, identical in shape to BusLocal
	private handlers: Record<string, Set<MessageHandler<any>>>;
	// one live connection per allowlisted peer, redialed with backoff on drop
	private connections: Map<string, Connection>;

	async publish<T>(channel: string, payload: T): Promise<void> {
		// 1. dispatch locally first (a publisher observes its own message, like BusRedis)
		// 2. frame: [4-byte BE length][serialized {channel, payload}]
		// 3. write the frame to every live peer connection
	}

	async subscribe<T>(channel: string, cb: MessageHandler<T>): Promise<void> {
		/* local only */
	}
	async unsubscribe<T>(channel: string, cb: MessageHandler<T>): Promise<void> {
		/* local only */
	}
}
```

**Trust enforcement, concretely.** The accept loop is the ACL:

```typescript
const incoming = await endpoint.acceptNext();
const conn = await (await incoming.accept()).connect();
if (!allowlist.has(conn.remoteId().toString())) {
	conn.close(1n, Buffer.from('unauthorized'));
	continue;
}
```

`remoteId()` is the QUIC-authenticated remote public key — an unauthorized node cannot forge it, and unlike the gossip
design there is no topic it could guess its way into.

**Framing.** QUIC gives ordered reliable streams but no message boundaries, so each message is length-prefixed. Use one
long-lived uni stream per direction per connection and pull length-prefixed frames off it, rather than a stream per
message (stream setup per event would be wasteful at log volume).

**Delivery semantics** are unchanged from Redis pub/sub: fire-and-forget, no replay after reconnect. A node that drops
off misses events until it redials.

**Key reused utilities** (already in `packages/memory/src/utils/`):

- `serialize` / `deserialize` — JSON ↔ Uint8Array
- `compress` / `decompress` — optional gzip
- `isCompressed` — detect compressed frames

**Modified: `packages/memory/src/bus/lib/create.ts`**

Add `'iroh'` branch alongside `'local'` and `'redis'`.

**Modified: `packages/memory/src/bus/types/config.ts`**

Add `BusConfigIroh` to the `BusConfig` union.

**Modified: `api/src/bus/lib/use-bus.ts`**

Add detection for iroh config (env vars or explicit config object) alongside the existing `redisConfigAvailable()`
check.

### Phase 2 — Node identity and trust

Each Directus node gets a persistent Ed25519 key pair (iroh `NodeId`). On startup, peer nodes register their `NodeId`
with the master. The master maintains an allowlist.

**Trust is enforced at the endpoint level.** In the connection accept handler, check `Connection.remoteId()` against the
allowlist and close connections from unknown keys. iroh exposes the QUIC-authenticated remote public key on every
connection, so this is a direct API call — but it is application code, not an iroh config flag.

> _Historical note:_ an earlier draft planned to use gossip topics and warned that bootstrap peers are not an ACL —
> topic IDs derived from `sha256(channel name)` are guessable, and iroh-gossip's HyParView membership will exchange
> messages with any peer that connects and knows the topic. That concern is moot now: with a direct mesh there is no
> topic to guess into, and the only way to receive bus traffic is to be dialed by, or accepted by, an allowlisted node.

**New env vars:**

- `IROH_NODE_KEY` — base64-encoded Ed25519 private key (generated once, stored persistently)
- `IROH_RELAY_URL` — address of the relay/master node
- `IROH_TRUSTED_NODES` — comma-separated list of trusted peer `NodeId`s

#### Key registry in `directus_users`

Directus auth stays the identity layer; iroh keys hang off it. Design constraints:

- **Public keys only.** The `NodeId` (Ed25519 public key) is stored in Directus; private keys are generated and kept on
  the owning machine/device, never transmitted or stored server-side.
- **A `NodeId` identifies a device, not a user.** A user with a laptop and a phone has two NodeIds. Model this
  one-to-many — a related `directus_user_devices`-style table (`user`, `node_id`, `label`, `last_seen`, `status`) rather
  than a single column on `directus_users`.
- **Registration must prove key possession.** An authenticated REST call registers a NodeId by signing a server-issued
  nonce with the corresponding private key; otherwise any user can claim any key.
- **Revocation must propagate.** Deactivating a user (or a device) has to reach every node's in-memory allowlist — nodes
  subscribe to allowlist-change events on the bus and/or re-fetch periodically. An entry in the DB alone revokes
  nothing.
- **Infra node keys are separate.** `IROH_TRUSTED_NODES` (infra peers, full bus access) and the user-device registry (no
  bus access, P2P data layer only) are distinct trust tiers and should never be merged into one list.

**This device registry converges with two other device-key primitives.** The iroh `NodeId`, the passkey credential
(AUTH_NATIVE.md), and the write-capability device key (P2P_TRUST_LAYER.md) are all "prove possession of a device-held
private key." AUTH_NATIVE.md Phase 5 and the trust layer both call for merging them into one `directus_user_devices`
table — enroll a device once, get all three facets.

### Phase 3 — Relay node setup (master as relay + backup)

The vision: the master Directus deployment is both the iroh **relay** and the always-on **backup node** for the network.
Both are viable, but they are two separate components with different properties — keep them named separately:

**The relay** is a standalone iroh relay process. It handles NAT traversal — nodes try direct QUIC first, fall back
through the relay. It only forwards **end-to-end encrypted** QUIC traffic; it never sees plaintext, stores nothing, and
participates in no protocol. Iroh provides a ready-made relay server binary (`iroh-relay`, Rust).

> **Decision — do NOT collocate the relay with Directus.** Earlier drafts ran the relay as a sidecar next to the master
> Directus container. That defeats the entire offline story: master goes down → relay goes down → NAT traversal fails →
> peers cannot find each other at precisely the moment they are supposed to take over. Relays are stateless, cheap, and
> see only ciphertext, so there is no reason to couple them to the thing whose failure they must survive.
>
> **Host relays independently — at least two, in different places — or use n0's public relays**
> (`RelayMode.defaultMode()`, the default when `relayUrls` is omitted). Start with n0's public relays for development
> and self-host later; the config is a single env var either way.

- It **cannot be embedded** in the Node.js process — the relay is not exposed through the Node bindings.
- A self-hosted relay needs its own hostname and TLS certificate (relays speak HTTPS for the initial handshake).

**The backup node** is the master's iroh endpoint acting as a pinned, always-available _content provider_ — see Phase 5.
Data availability comes from this role, not from the relay.

**Options, in order of preference:**

1. Use n0's public relays (zero ops; fine for dev and small deployments)
2. Self-host 2+ `iroh-relay` instances on separate cheap infrastructure, independent of the Directus hosts
3. ~~Sidecar next to the master Directus container~~ — rejected, see the decision box above

### Phase 4 — SynchronizationManager (stretch goal)

`api/src/synchronization.ts` uses Redis for distributed clock coordination in multi-node setups. For a single-writer
architecture, the in-memory implementation (`SynchronizationManagerMemory`) is sufficient on the master node — no Redis
needed. Leave this alone initially.

If true multi-writer is ever needed, the `SynchronizationManager` interface is the right place to add iroh-backed
distributed locking using iroh's key-value capabilities.

### Phase 5 — Iroh storage driver (separate, additive)

> **Blocked in Node.** `@number0/iroh@1.1.0` ships no `iroh-blobs`. There is no JS API for content-addressed blob
> storage or fetch. This phase cannot be built as written.
>
> Remaining options, none of them free: (a) wait for blobs to land in the Node bindings; (b) implement a minimal
> content-addressed transfer protocol ourselves over raw QUIC streams on a dedicated ALPN — very doable for
> fetch-by-hash, but we would own the resumption, verification, and provider-discovery logic; (c) do blob transfer in
> the Rust side of the Tauri clients, where full `iroh-blobs` is available, and leave the Node servers using ordinary
> storage drivers. **(c) is the most promising** given the client apps are Tauri anyway — but it means blob P2P is a
> client-side capability, not a Directus storage driver.
>
> Deprioritized until the bus works. Files are not on the critical path for the offline story.

`@directus/storage` has a clean driver interface. An iroh-backed storage driver would store file blobs content-addressed
(by hash) and fetch them from peers. This is entirely independent of the bus integration.

**Master as the guaranteed provider**: the master node pins every blob and always serves as a provider of last resort.
Peers and user devices can fetch from whoever is closest/online, but content is never unavailable just because peers are
offline. This is the part of the "backup node" idea that works exactly as imagined — for the **file/blob layer**. It
applies to the public data tier below as well.

## The P2P data layer (tiered)

The tempting version of "distributed data across users" — every device holds a shard/replica of one shared database,
syncing over iroh — **does not work as a single blob**, for one structural reason:

> **Permissions are enforced in the API layer, not the database.** `getPayload()` re-fetches under the client's
> `accountability`; the DB itself contains everything. Handing a user-run node a _full_ replica (SQL dump, iroh-synced
> dataset, anything) gives that user the complete raw database — every user's data — with the permission system
> bypassed.

The working version is not one blob but **data classified into tiers, each with its own mechanism.** This layer is
**opt-in per instance** (env-gated); nothing here changes a vanilla deployment.

| Tier                                   | Example                                   | Storage                                                                | Access control                                                   | Survives instance offline?               |
| -------------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------- |
| **0 — Server-authoritative**           | schema, config, sensitive relational data | Directus SQL only                                                      | Directus permissions (unchanged)                                 | No — by design                           |
| **1 — Private E2E**                    | messages, DMs                             | device-only; iroh carries ciphertext, server is a dumb encrypted relay | key distribution (who holds the key)                             | **Yes, fully** — never needed the server |
| **2 — Public read / signed write**     | public directory, comments                | replicated peer-to-peer over iroh QUIC + CRDT                          | **capability certificates** signed by Directus; verified offline | **Yes — reads and writes**               |
| **3 — Permission-filtered sync scope** | a user's own private slice                | master exports the permitted subset; writes flow back through the API  | Directus permissions                                             | Reads yes; writes queue until online     |

### The write rule (Tier 2)

There are **no public writes anywhere** — public data is read-only to the world, and every write is capability-gated.
That single constraint removes the sybil / spam / moderation problems of open peer-to-peer contribution. A peer accepts
a write iff:

> it is signed by a device key carrying a **non-expired capability, signed by the Directus root**, granting exactly that
> write.

"Must be authenticated as an approved user to write" is enforced **cryptographically, not by a live session**, so it
keeps working when Directus is offline — and degrades _safely_ to read-only as short-lived capabilities expire. The full
mechanism (Directus-as-CA, per-device certs, hybrid Ed25519 + ML-DSA-65 signatures, revocation via TTL, the CRDT
apply-gate, and what we borrow from Keet / Delta Chat) is specified in **[P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md)**.

### Env-var gating

The data layer only activates when configured:

- `P2P_ENABLED` — master switch (off = vanilla Directus).
- `P2P_WRITE_POLICY=capability` — enforce the write rule above.
- `P2P_PUBLIC_COLLECTIONS` — which collections replicate as public-read (Tier 2).
- `P2P_CA_ROOT_KEY` / `P2P_CA_ROOT_PUBLIC`, `P2P_CERT_TTL`, `P2P_CERT_ALGO` — CA identity and cert policy (see
  P2P_TRUST_LAYER.md).

### What stays classical

- **Tier 0 / Tier 3** sensitive relational data keeps Directus's real permission system. Don't cryptographically
  distribute what doesn't need to be.
- **Infra peer API nodes** (trusted, full-data) still use plain database replication — PostgreSQL streaming replication
  or SQLite + Litestream — not iroh sync.
- **Tier 1 encryption** is out of scope for the first build; see P2P_TRUST_LAYER.md → Future work.

## Known Constraints

- ~~Gossip message size (4KiB)~~ — **no longer applies.** QUIC streams carry arbitrary-length framed messages, so the
  full-schema publish (`get-schema.ts:111`), collab ops, and PQ signatures all ride the bus unmodified.
- **Mesh size** — a direct mesh is O(n²) connections. Fine for the 3–10 trusted infra nodes this is designed for; it is
  **not** a design for hundreds of peers. If the infra tier ever grows past ~20 nodes, revisit (designated hub nodes, or
  gossip if it lands in the bindings). The client-app tier has the same question at much larger n — see Open Questions.
- **Delivery semantics** — fire-and-forget, no replay after reconnect. Redis pub/sub has the same semantics, so nothing
  regresses — but state it: a node that drops off misses events, and WebSocket clients on that node silently miss pushes
  until the next event. Redial with backoff bounds the window.
- **Head-of-line blocking** — all channels sharing one QUIC stream means a large schema payload delays log lines behind
  it. If this bites, split hot/cold channels onto separate streams on the same connection.
- **No browser support** — `@number0/iroh` is NAPI-native with no wasm build. Any participant in the P2P layer must be a
  native app (Tauri desktop, mobile) or a Node process. The admin SPA is online-only by decision.
- **Raw write input rides the bus** — the `payload` field in `websocket.event` messages is the raw write input.
  _Corrected 2026-09-29:_ an earlier draft called stripping it mandatory, but it cannot be stripped. Receivers read it:
  collaborative editing inspects it (`websocket/collab/collab.ts:104`, `:142`), and `relations.delete` carries its keys
  in it. Redis carries the same bytes upstream. What protects it is the bus trust boundary, the `EndpointId` allowlist.
  That is one more reason the bus must never admit a user-run device.
- **No shared response cache** — iroh distributes _invalidations_, not a key-value store. Schema and permission caches
  stay correct (see [IROH_BUS_WIRING.md](./IROH_BUS_WIRING.md) step 6), but the optional response cache
  (`CACHE_ENABLED`) is purged only on the node that handled a write. The API logs a warning at startup when this
  combination is configured. See [Production readiness](./IROH_BUS_WIRING.md#production-readiness).

## Files to Modify

> **Superseded (2026-09-29).** This was the original Phase 1 plan. The `isDistributedSetup()` rows were never built as
> written; step 6 in [IROH_BUS_WIRING.md](./IROH_BUS_WIRING.md) replaced them. See its
> [Results](./IROH_BUS_WIRING.md#results) for the files that actually changed.

| File                                                          | Change                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `packages/memory/src/bus/lib/iroh.ts`                         | New — `BusIroh` implementation                                         |
| `packages/memory/src/bus/lib/create.ts`                       | Add `'iroh'` branch                                                    |
| `packages/memory/src/bus/types/config.ts`                     | Add `BusConfigIroh` type                                               |
| `packages/memory/src/bus/types/index.ts`                      | Export new type                                                        |
| `api/src/bus/lib/use-bus.ts`                                  | Detect iroh config, return `BusIroh`                                   |
| `api/src/redis/utils/redis-config-available.ts` (or new util) | Introduce `isDistributedSetup()` = Redis or iroh configured            |
| `api/src/cache.ts`                                            | Gate `schemaChanged` subscription on `isDistributedSetup()`, not Redis |
| `api/src/permissions/cache.ts`                                | Same — otherwise stale permissions on peer nodes                       |
| `api/src/utils/store.ts`                                      | Same gate for the shared KV store decision                             |

No changes needed to:

- `hooks.ts` — already transport-agnostic
- `subscribe.ts` — already transport-agnostic
- `emitter.ts` — untouched
- `synchronization.ts` — use in-memory for single-writer
- Permission _enforcement_ — untouched by design (but see permission cache gating above)

Degrades acceptably without changes (verify per deployment): `api/src/lock/lib/use-lock.ts`,
`api/src/telemetry/counter/use-counters.ts` — both fall back to in-process implementations when Redis is absent.

## Local dev & test setup

Verified working 2026-08-25 on this machine. No Docker required — `sqlite3@5.1.7` is already an `api` dependency, and
SQLite is the better fit for multi-node testing anyway (two DB files instead of two containers).

```bash
pnpm --filter "@directus/api^..." build   # build all workspace deps of the api
cd api && pnpm cli bootstrap              # migrations + first admin user
cd api && pnpm dev                        # tsx watch, hot reload
```

`api/.env` (gitignored) — the working local config:

```ini
KEY="<uuid>"
SECRET="<random base64>"
DB_CLIENT="sqlite3"
DB_FILENAME="./data.db"
ADMIN_EMAIL="<your-admin-email>"
ADMIN_PASSWORD="<your-admin-password>"
PORT="8042"
PUBLIC_URL="http://localhost:8042"
WEBSOCKETS_ENABLED="true"
TELEMETRY="false"
```

**Port 8042, not the 8055 default** — something else already occupies 8055 on this machine. Admin UI at
`http://localhost:8042/admin`.

`WARN: Spatialite isn't installed` on boot is benign (geometry column types only).

### The test ladder

Each rung is independently verifiable; do not skip ahead. Rungs 2 and 3 are planned in detail in
**[IROH_BUS_WIRING.md](./IROH_BUS_WIRING.md)**.

| Rung | Goal                                                                                             | Status  |
| ---- | ------------------------------------------------------------------------------------------------ | ------- |
| 0    | The fork boots unmodified; login and authed requests work                                        | ✅ done |
| 1    | `BusIroh` satisfies the `Bus` interface across two processes, outside Directus                   | ✅ done |
| 2    | Two Directus nodes, one shared SQLite file, no Redis; write on A → WebSocket push on B           | ✅ done |
| 3    | Distributed permission-cache correctness — see [IROH_BUS_WIRING.md](./IROH_BUS_WIRING.md) step 6 | ✅ done |

Rung 1 is deliberately outside Directus: the `Bus` contract is three methods, so `BusIroh` can be proven or killed
against the existing `packages/memory/src/bus/lib/*.test.ts` suite plus a two-process harness, with no server involved.

Rung 2 uses **one shared SQLite file for both nodes**, which sidesteps the DB-replication open question entirely — the
point of that rung is to prove bus event propagation, not replication.

## Open Questions

- **DB replication (infra peers)** — peer API nodes need their own DB copy to re-fetch items under client permissions.
  Options: PostgreSQL streaming replication, SQLite with Litestream, or peer nodes query the master DB directly over a
  secure tunnel.
- **Client-tier topology at scale** — the infra mesh is small and fully connected, but "all user devices peer with each
  other" is O(n²) and the bindings have no gossip to fall back on. Needs an answer before the client tier grows: a few
  always-on superpeers, sync-with-k-random-peers, or a rendezvous scheme. Not blocking Phase 1. _Proposed answer:
  community nodes are the superpeers, arranged hub and spoke. See [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md)._
- **Blob transfer without iroh-blobs** — see Phase 5; likely solved on the Tauri/Rust side rather than in Node.
- **Tier-2 dataset format** — snapshot vs. delta encoding, CRDT choice (Automerge for document-shaped vs. signed
  append-only log for feed-shaped), and on-device storage format are open. See P2P_TRUST_LAYER.md → CRDT / apply-gate.

## Resolved Questions

- **iroh Node.js bindings maturity** — resolved. iroh 1.0 shipped June 2026 with a wire-protocol stability guarantee and
  official bindings for Node.js (`@number0/iroh`, currently v1.1.0, NAPI-based, Node-only — not browsers).
- **Does the gossip API exist in the bindings?** — resolved: **no.** Verified 2026-08-25 by inspecting the published
  package; it ships the core endpoint only. Phase 1 is a direct QUIC mesh instead. See
  [Verified against the shipped bindings](#verified-against-the-shipped-bindings). This was a net simplification.
- **Is this rebasable against upstream Directus?** — resolved: **no, it is a hard fork.** Upstream files may be
  refactored in place where that yields a better design; `BusChannels` (the shared channel registry extracted from
  `BusLocal`, `BusRedis` and `BusIroh`) is the first instance. We own what we touch.
- **What runs the offline client?** — resolved: **Tauri desktop apps and native mobile apps.** The Directus admin SPA is
  a browser app and is explicitly _not_ required to work offline. This settles the platform question that the no-wasm
  constraint forced.
- **Where do relays run?** — resolved: **independently of Directus** (n0 public relays to start, self-hosted later).
  Collocating them with the master node would make the outage story fail exactly when it matters.
- **Cross-user data sharing** — resolved into the tiered model above. The naive "one shared replica" is rejected
  (permission bypass); the viable design is per-tier, with Tier 2 authorized by capability certificates
  (P2P_TRUST_LAYER.md) rather than by handing out data.
- **Signature scheme** — resolved: hybrid **Ed25519 + ML-DSA-65** (FIPS 204) via `@noble/post-quantum`, for quantum
  resistance without dropping battle-tested classical crypto.
