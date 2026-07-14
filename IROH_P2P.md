# Iroh P2P Integration Plan

Replacing the Redis pub/sub message bus with an [iroh](https://iroh.computer) QUIC-based p2p transport, enabling Directus nodes to communicate without a central broker.

## Why

The default Directus clustering model requires Redis as a shared message broker. Every node must connect to the same Redis instance for realtime events to propagate between nodes and reach WebSocket subscribers. This creates a centralized dependency that conflicts with a self-hosted, decentralized deployment model.

Iroh provides NAT-traversal, direct peer-to-peer QUIC connections, and a built-in gossip protocol that maps cleanly onto Directus's existing `Bus` interface. Nodes connect through an iroh relay server (which can be collocated with the master Directus node) and then establish direct connections wherever the network allows.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                     iroh relay / master node                │
│                                                             │
│  ┌──────────────┐    ┌──────────────┐    ┌──────────────┐  │
│  │  Directus    │    │  iroh relay  │    │  SQL DB      │  │
│  │  API (rw)    │◄──►│  (QUIC fwd)  │    │  (writer)    │  │
│  └──────┬───────┘    └──────────────┘    └──────────────┘  │
│         │ BusIroh                                           │
└─────────┼───────────────────────────────────────────────────┘
          │ iroh gossip (QUIC, TLS)
    ┌─────┴──────────────────────────┐
    │                                │
┌───▼──────────┐          ┌──────────▼───┐
│ Directus     │          │ Directus     │
│ API (ro)     │          │ API (ro)     │
│              │          │              │
│ WebSocket    │          │ WebSocket    │
│ clients      │          │ clients      │
└──────────────┘          └──────────────┘
```

**Single-writer model**: only the master node writes to SQL. Peer nodes receive bus events, re-fetch the affected items from their own DB replica under each connected client's permissions, and push to local WebSocket subscribers.

**Two kinds of peers — a hard line**: everything in this diagram is *trusted infrastructure* operated by the project owner. The bus carries far more than realtime item events (see below): server logs, collaborative-editing operations, extension reload signals, full schema payloads, cache invalidation. A user-run device must **never** join the bus gossip topics — it would receive all of that regardless of the user's permissions. User devices interact via the API and, later, via permission-filtered sync scopes (see "Distributed data across users" below). Only infra nodes speak bus.

## How the Existing Bus Works

Understanding the current system is essential before modifying it.

### Event flow for a write

1. A REST or GraphQL write hits the master node
2. The service layer writes to the DB, then calls `emitter.emitAction('items.update', data)`
3. `api/src/websocket/controllers/hooks.ts` has registered `emitter.onAction()` listeners for every collection event
4. Each listener calls `messenger.publish('websocket.event', event)` — where `messenger` is the `Bus`
5. The bus delivers the message to all nodes
6. Each node's `SubscribeHandler` (`api/src/websocket/handlers/subscribe.ts`) receives it via `messenger.subscribe('websocket.event', handler)`
7. `dispatch()` iterates local WebSocket subscriptions and calls `getPayload(subscription, client.accountability, schema, event)`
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

The Redis implementation (`BusRedis`) and the local implementation (`BusLocal`) both satisfy this interface. `BusIroh` will be a third implementation.

**Caveat — the transport swap alone is not enough.** Several subsystems gate their *distributed* behavior on `redisConfigAvailable()`, not on "a distributed bus exists":

- `api/src/cache.ts:41` — the `schemaChanged` bus subscription (cache auto-purge across nodes) is skipped entirely without Redis → peer nodes serve stale caches after schema changes.
- `api/src/permissions/cache.ts:6` and `api/src/utils/store.ts:20` — permission/KV caches fall back to local-only → **peer nodes keep stale permissions** after a permission change on the master, until TTL expiry.
- `api/src/lock/lib/use-lock.ts:17` and `api/src/telemetry/counter/use-counters.ts:17` — degrade silently to in-process implementations.

These checks need to be generalized to something like `isDistributedSetup()` (Redis *or* iroh bus configured), or the staleness must be explicitly accepted and TTL-bounded. The permission-cache one is a correctness issue, not a nice-to-have.

### What else rides the bus

The bus is not just `websocket.event`. Verified channels in `api/src`:

| Channel | Source | Content |
|---|---|---|
| `websocket.event` | `websocket/controllers/hooks.ts` | item event skeletons (collection, action, keys, raw write payload) |
| `logs` | `logger/logs-stream.ts` | live server logs (sensitive) |
| `COLLAB_BUS` | `websocket/collab/messenger.ts` | collaborative editing ops, incl. field values |
| `schemaChanged` | `cache.ts`, `services/graphql/schema-cache.ts` | cache invalidation |
| per-machine keys | `extensions/lib/sync/sync.ts`, `extensions/manager.ts` | extension sync/reload coordination |
| schema exchange | `utils/get-schema.ts:111` | **the entire schema object** |

This is why the infra-vs-user-device line above is hard, and why message size limits matter (see Known Constraints).

### Permissions are not the bus's concern

The bus carries a notification skeleton only:
```typescript
{ collection: 'articles', action: 'update', keys: [42], payload: { title: '...' } }
```

The `payload` here is the raw write input — not what gets sent to WebSocket clients. `getPayload()` always re-fetches from the DB using the connected client's `accountability`. If the client lacks permission to see the item, `readMany()` returns `[]` and the event is silently dropped. `BusIroh` requires no permission logic.

## Implementation Plan

### Phase 1 — BusIroh (the transport swap)

**New file: `packages/memory/src/bus/lib/iroh.ts`**

```typescript
import type { Bus, MessageHandler } from '../types/class.js';
import { serialize, deserialize, compress, decompress, isCompressed } from '../../utils/index.js';

export interface IrohBusConfig {
    node: IrohNode;               // initialized iroh node (@number0/iroh)
    trustedNodeIds: string[];     // Ed25519 public keys of peer Directus nodes
    namespace?: string;           // channel prefix, default 'directus'
}

export class BusIroh implements Bus {
    private node: IrohNode;
    private handlers: Record<string, Set<MessageHandler<any>>>;
    private topicStreams: Map<string, AbortController>;
    private namespace: string;
    private trustedNodeIds: string[];

    constructor(config: IrohBusConfig) { ... }

    async publish<T>(channel: string, payload: T): Promise<void> {
        const topicId = channelToTopicId(channel, this.namespace); // sha256 hash
        const bytes = serialize(payload);                           // reuse existing util
        // optionally compress (same threshold as BusRedis: 1000 bytes)
        await this.node.gossip().broadcast(topicId, bytes);
    }

    async subscribe<T>(channel: string, callback: MessageHandler<T>): Promise<void> {
        // register local handler
        // if first subscriber on this channel: join gossip topic, start pump loop
    }

    async unsubscribe<T>(channel: string, callback: MessageHandler<T>): Promise<void> {
        // remove handler
        // if last subscriber: abort pump loop, leave gossip topic
    }

    private async pumpTopic(channel: string, topicId: TopicId, abort: AbortController) {
        // async iterator over gossip messages → deserialize → dispatch to handlers
    }

    private channelToTopicId(channel: string): TopicId { ... }
}
```

**Key reused utilities** (already in `packages/memory/src/utils/`):
- `serialize` / `deserialize` — JSON ↔ Uint8Array
- `compress` / `decompress` — optional gzip
- `isCompressed` — detect compressed frames

**Modified: `packages/memory/src/bus/lib/create.ts`**

Add `'iroh'` branch alongside `'local'` and `'redis'`.

**Modified: `packages/memory/src/bus/types/config.ts`**

Add `BusConfigIroh` to the `BusConfig` union.

**Modified: `api/src/bus/lib/use-bus.ts`**

Add detection for iroh config (env vars or explicit config object) alongside the existing `redisConfigAvailable()` check.

### Phase 2 — Node identity and trust

Each Directus node gets a persistent Ed25519 key pair (iroh `NodeId`). On startup, peer nodes register their `NodeId` with the master. The master maintains an allowlist.

**Correction — bootstrap peers are not an ACL.** Passing allowlisted `NodeId`s as bootstrap peers only tells iroh *how to join* the topic; iroh-gossip's swarm membership (HyParView) will exchange messages with any peer that can connect and knows the topic ID — and topic IDs derived from `sha256(channel name)` are guessable. Treat topic IDs as public. Trust must be enforced at the **endpoint level**: in the connection accept handler, check the remote `NodeId` against the allowlist and close connections from unknown keys. iroh exposes the authenticated remote key on every connection, so this is straightforward — but it is application code, not an iroh config flag.

**New env vars:**
- `IROH_NODE_KEY` — base64-encoded Ed25519 private key (generated once, stored persistently)
- `IROH_RELAY_URL` — address of the relay/master node
- `IROH_TRUSTED_NODES` — comma-separated list of trusted peer `NodeId`s

#### Key registry in `directus_users`

Directus auth stays the identity layer; iroh keys hang off it. Design constraints:

- **Public keys only.** The `NodeId` (Ed25519 public key) is stored in Directus; private keys are generated and kept on the owning machine/device, never transmitted or stored server-side.
- **A `NodeId` identifies a device, not a user.** A user with a laptop and a phone has two NodeIds. Model this one-to-many — a related `directus_user_devices`-style table (`user`, `node_id`, `label`, `last_seen`, `status`) rather than a single column on `directus_users`.
- **Registration must prove key possession.** An authenticated REST call registers a NodeId by signing a server-issued nonce with the corresponding private key; otherwise any user can claim any key.
- **Revocation must propagate.** Deactivating a user (or a device) has to reach every node's in-memory allowlist — nodes subscribe to allowlist-change events on the bus and/or re-fetch periodically. An entry in the DB alone revokes nothing.
- **Infra node keys are separate.** `IROH_TRUSTED_NODES` (infra peers, full bus access) and the user-device registry (no bus access, future sync scopes only) are distinct trust tiers and should never be merged into one list.

### Phase 3 — Relay node setup (master as relay + backup)

The vision: the master Directus deployment is both the iroh **relay** and the always-on **backup node** for the network. Both are viable, but they are two separate components with different properties — keep them named separately:

**The relay** is a standalone iroh relay process collocated with the master Directus node. It handles NAT traversal — nodes try direct QUIC first, fall back through the relay. It only forwards **end-to-end encrypted** QUIC traffic; it never sees plaintext, stores nothing, and participates in no protocol. Iroh provides a ready-made relay server binary (`iroh-relay`, Rust).

- Run it as a sidecar container alongside the master Directus container (docker-compose service).
- It **cannot be embedded** in the Node.js process — the relay is not exposed through the Node bindings.
- It needs its own hostname and TLS certificate (relays speak HTTPS for the initial handshake).

**The backup node** is the master's iroh endpoint acting as a pinned, always-available *content provider* — see Phase 5. Data availability comes from this role, not from the relay.

**Options:**
- Run `iroh-relay` as a sidecar alongside the master Directus Docker container (recommended)
- Or run it on separate infrastructure entirely — the relay is stateless and trivially cheap

### Phase 4 — SynchronizationManager (stretch goal)

`api/src/synchronization.ts` uses Redis for distributed clock coordination in multi-node setups. For a single-writer architecture, the in-memory implementation (`SynchronizationManagerMemory`) is sufficient on the master node — no Redis needed. Leave this alone initially.

If true multi-writer is ever needed, the `SynchronizationManager` interface is the right place to add iroh-backed distributed locking using iroh's key-value capabilities.

### Phase 5 — Iroh storage driver (separate, additive)

`@directus/storage` has a clean driver interface. An iroh-backed storage driver would store file blobs content-addressed (by hash) via iroh-blobs and fetch them from peers. This is entirely independent of the bus integration and can be built in parallel or later.

**Master as the guaranteed provider**: the master node pins every blob and always serves as a provider of last resort. Peers and user devices can fetch from whoever is closest/online, but content is never unavailable just because peers are offline. This is the part of the "backup node" idea that works exactly as imagined — for the **file/blob layer**. It does not extend to the SQL database (see next section).

### Distributed data across users — reframed

The tempting version — user devices hold shards/replicas of the database, syncing over iroh, with the master as fallback — **does not work with Directus**, for two structural reasons:

1. **Permissions are enforced in the API layer, not the database.** `getPayload()` re-fetches under the client's `accountability`; the DB itself contains everything. Any full replica handed to a user-run node (SQL dump, iroh-synced dataset, anything) gives that user the complete raw database — every user's data, every collection — with the permission system bypassed entirely.
2. **Multi-writer needs conflict resolution.** Once user devices can write while offline or peer-to-peer, you need CRDTs or an equivalent merge strategy. iroh-docs exists but is not part of iroh 1.0's stability commitment and is not actively developed; building the data layer on it is a risk. The whole plan's single-writer model exists precisely to avoid this.

**The viable version — master-anchored, permission-filtered sync scopes:**

- The master stays the single source of truth (single-writer SQL, unchanged).
- For each user, the master exports a **sync scope**: the subset of data that user's `accountability` permits, produced by running the export *through the permission layer* (the same enforcement as the REST API). That scope is what syncs to the user's devices — as signed snapshots/deltas over iroh blobs or direct QUIC streams.
- Writes from user devices always flow back through the master API (online, or queued locally and replayed), where permissions and validation apply as normal. No peer-to-peer writes to shared data.
- The fallback property is preserved: the master is always available, always complete; user devices are caches of their own slice.

For **infrastructure** peer API nodes (trusted, full-data), plain database replication remains the answer: PostgreSQL streaming replication or SQLite + Litestream, as listed in Open Questions.

## Known Constraints

- **Gossip message size** — iroh-gossip defaults to a 4KiB max message size (configurable). Two bus usages blow past it today: `api/src/utils/get-schema.ts:111` publishes the entire schema object, and the collab channel carries editing ops with field values. Options: raise the limit for infra topics, chunk large messages, or move schema exchange to direct QUIC streams / blob tickets and keep gossip for small notifications. Logs (`logs-stream.ts`) are small per-message but high-volume — verify gossip throughput is acceptable or scope the `logs` channel out of the iroh bus.
- **Delivery semantics** — gossip is best-effort, unordered, with no replay after reconnect. Redis pub/sub has the same fire-and-forget semantics, so nothing regresses — but state it: a node that drops off the topic misses events, and WebSocket clients on that node silently miss pushes until the next event.
- **Payload stripping is mandatory, not optional** — the `payload` field in `websocket.event` messages is the raw write input. Since `getPayload()` re-fetches from the DB anyway, strip it before publishing. On a broadcast gossip topic there is no reason to ship write input to every node.

## Files to Modify

| File | Change |
|---|---|
| `packages/memory/src/bus/lib/iroh.ts` | New — `BusIroh` implementation |
| `packages/memory/src/bus/lib/create.ts` | Add `'iroh'` branch |
| `packages/memory/src/bus/types/config.ts` | Add `BusConfigIroh` type |
| `packages/memory/src/bus/types/index.ts` | Export new type |
| `api/src/bus/lib/use-bus.ts` | Detect iroh config, return `BusIroh` |
| `api/src/redis/utils/redis-config-available.ts` (or new util) | Introduce `isDistributedSetup()` = Redis or iroh configured |
| `api/src/cache.ts` | Gate `schemaChanged` subscription on `isDistributedSetup()`, not Redis |
| `api/src/permissions/cache.ts` | Same — otherwise stale permissions on peer nodes |
| `api/src/utils/store.ts` | Same gate for the shared KV store decision |

No changes needed to:
- `hooks.ts` — already transport-agnostic
- `subscribe.ts` — already transport-agnostic
- `emitter.ts` — untouched
- `synchronization.ts` — use in-memory for single-writer
- Permission *enforcement* — untouched by design (but see permission cache gating above)

Degrades acceptably without changes (verify per deployment): `api/src/lock/lib/use-lock.ts`, `api/src/telemetry/counter/use-counters.ts` — both fall back to in-process implementations when Redis is absent.

## Open Questions

- **DB replication (infra peers)** — peer API nodes need their own DB copy to re-fetch items under client permissions. Options: PostgreSQL streaming replication, SQLite with Litestream, or peer nodes query the master DB directly over a secure tunnel.
- **Gossip vs. direct messaging** — iroh gossip is broadcast to all topic members. For point-to-point node communication (e.g., master→peer commands, schema exchange, sync-scope delivery), iroh's direct connection API is likely the better fit.
- **Sync scope format** — for user-device sync (see "Distributed data across users"): snapshot vs. delta encoding, signing, and local storage format on the device are all open.

## Resolved Questions

- **iroh Node.js bindings maturity** — resolved. iroh 1.0 shipped June 2026 with a wire-protocol stability guarantee and official, stability-committed bindings for Node.js (`@number0/iroh` v1.0.x, NAPI-based, Node-only — not browsers). Verify the gossip API surface in `iroh-js` covers subscribe/broadcast/leave before Phase 1, but the maintenance-risk concern is gone.
