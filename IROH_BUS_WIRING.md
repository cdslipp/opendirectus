# Iroh Bus Wiring — Rungs 2 & 3

How `BusIroh` gets from "a proven library" to "carrying real Directus traffic between two nodes with no Redis."

> Companion to [IROH_P2P.md](./IROH_P2P.md), which covers the design and the ladder this plan climbs. Rung 1 is done and
> verified; this doc is rungs 2 and 3.

> **Status — 2026-09-14.** Steps 1–5 **implemented and verified**; rung 2 passes. Step 6 (the distributed
> permission/schema cache) is **still open** and is the remaining blocker for multi-node production use. See
> [Results](#results) at the end.

## What is actually missing

`BusIroh` is complete and tested. What does not exist is every line of code that would cause Directus to construct one:

| Missing                          | Consequence                                                                 |
| -------------------------------- | --------------------------------------------------------------------------- |
| An `Endpoint` the API owns       | `BusConfigIroh.endpoint` is caller-supplied; nobody supplies it             |
| A persistent node identity       | A restart mints a new `EndpointId` and every peer's allowlist goes stale    |
| A peer-address env format        | `peers` is `EndpointAddr[]`, not a list of ids — needs relay + direct addrs |
| An `iroh` branch in `use-bus.ts` | `useBus()` is still `redis ? redis : local`                                 |
| Env var registration             | `@directus/env` drops unregistered `IROH_*` vars                            |
| Shutdown                         | `onSignal` never closes the bus; an open endpoint holds the event loop open |
| Key/ticket tooling               | No way to generate an identity or tell a peer how to reach you              |

## The one structural problem, and the decision

**`Endpoint.bind()` is async. `useBus()` is sync, and it is called at module scope.**

`api/src/cache.ts:31` runs `const messenger = useBus()` in its module body. `server.ts` imports `app.js`, which imports
`cache.js`, so by the time any function runs, the bus has already been constructed. There is no synchronous point at
which an awaited endpoint could be handed to it.

Three options were considered:

1. **Make `useBus()` async.** Ripples into every module-scope caller and every consumer of those modules. Large,
   invasive, and touches upstream files we would rather not own.
2. **Make `cache.ts` lazy.** Smaller, but still changes upstream module semantics, and the same pattern likely recurs.
3. **Bind the endpoint before the import graph loads.** ← **chosen.**

`api/src/start.ts` is three lines and is ours. Initialize iroh there, then dynamically import the server so that
`app.js` — and therefore `cache.js`, and therefore `useBus()` — is not evaluated until the endpoint exists:

```typescript
// api/src/start.ts
import { initIroh } from './iroh/index.js';

await initIroh(); // no-op unless IROH_* is configured
const { startServer } = await import('./server.js');
startServer();
```

`useEndpoint()` then reads a synchronously-populated cache and throws if `initIroh()` never ran. This keeps the `Bus`
interface, `useBus()`, and every upstream call site exactly as they are.

**Both entry points need this, and the CLI one matters most.** `api/src/cli/run.ts` is the production path — the Docker
image runs `node cli.js bootstrap` then `pm2-runtime` → `cli.js start` → `@directus/api/cli/run.js`, and `cli/index.ts`
imports `startServer` statically. `start.ts` is only used by `pnpm dev`. Both got the same treatment.

Binding an endpoint on every CLI invocation is safe: every command under `api/src/cli/commands/` calls `process.exit()`
on all paths, so none of them waits on the event loop. Verified — `directus count` with iroh configured exits in 2s.

## Step 1 — `api/src/iroh/`

Mirror the shape of `api/src/redis/` exactly, so it reads as a sibling.

```
api/src/iroh/
  index.ts                          re-exports
  lib/create-endpoint.ts            bind an Endpoint from env
  lib/use-endpoint.ts               memoized accessor + initIroh()
  lib/peers.ts                      parse IROH_PEERS into EndpointAddr[]
  utils/iroh-config-available.ts    irohConfigAvailable()
```

**`irohConfigAvailable()`** — copy `redis-config-available.ts` verbatim in structure:

```typescript
if ('IROH_ENABLED' in env) return env['IROH_ENABLED'] === true;
return Object.keys(env).some((key) => key.startsWith('IROH_'));
```

**`createEndpoint()`** — `Endpoint.bind({ secretKey, bindAddr, alpns }, relayMode)`:

- `secretKey`: `SecretKey.fromBytes([...Buffer.from(env.IROH_SECRET_KEY, 'base64')]).toBytes()`. Reject anything that is
  not 32 bytes with a clear error — a silently-wrong key produces a silently-wrong identity.
- `alpns`: `[Array.from(Buffer.from(env.IROH_ALPN ?? 'directus/bus/0'))]`. Must be set at bind time or `acceptNext()`
  never yields.
- `relayMode`: `IROH_RELAY_URLS` unset → `RelayMode.defaultMode()` (n0 public relays); `'disabled'` →
  `RelayMode.disabled()` (same-host/LAN testing); otherwise `RelayMode.customFromUrls(urls)`.

**`peers.ts`** — `IROH_PEERS` is a comma-separated list, each entry either:

- an **`EndpointTicket`** base32 string → `EndpointTicket.fromString(s).endpointAddr()`, carrying id + relay + direct
  addresses. This is the normal form.
- a bare **`EndpointId`** → `new EndpointAddr(EndpointId.fromString(s), null, null)`, relay discovery only.

Try ticket first, fall back to id, throw with the offending entry on both failures. The **same list can be set on every
node** — `BusIroh` already skips its own id (`iroh.ts:84`), and the deterministic dialer means the node with the larger
id only needs its peer's _id_ for the ACL, not its address.

## Step 2 — `api/src/bus/lib/use-bus.ts`

Insert an iroh branch ahead of the local fallback. Redis keeps priority if both are configured — an explicit, documented
precedence rather than an error:

```typescript
if (redisConfigAvailable()) {
	/* unchanged */
} else if (irohConfigAvailable()) {
	_cache.bus = createBus({
		type: 'iroh',
		endpoint: useEndpoint(),
		peers: usePeers(),
		namespace: (env['IROH_BUS_NAMESPACE'] as string) ?? 'directus:bus',
		...(env['IROH_ALPN'] ? { alpn: env['IROH_ALPN'] as string } : {}),
		onError: (error) => useLogger().warn({ err: error }, 'Iroh bus transport error'),
	});
} else {
	/* local */
}
```

`onError` matters: without it, every failed dial and dropped connection is swallowed and the first multi-node debugging
session has nothing to look at.

Extend `api/src/bus/lib/use-bus.test.ts` alongside.

## Step 3 — env registration

`@directus/env` drops variables it does not know about.

- `packages/env/src/constants/directus-variables.ts` (near the `REDIS_*` block, line ~66): add `IROH_ENABLED`,
  `IROH_SECRET_KEY`, `IROH_PEERS`, `IROH_RELAY_URLS`, `IROH_BIND_ADDR`, `IROH_ALPN`, `IROH_BUS_NAMESPACE`.
- `packages/env/src/constants/type-map.ts` (line ~46): `IROH_ENABLED: 'boolean'`, `IROH_PEERS: 'array'`,
  `IROH_RELAY_URLS: 'array'`, the rest `'string'`.

## Step 4 — shutdown

`api/src/server.ts:135` `onSignal()` destroys the database and nothing else. Add, before `database.destroy()`:

```typescript
await destroyBus(); // BusIroh.destroy() — closes peer connections
await closeEndpoint(); // endpoint.close() — the bus deliberately does not own this
```

`BusIroh.destroy()` exists (`iroh.ts:130`) but is not on the `Bus` interface, so `destroyBus()` needs an
`instanceof`/duck check. The endpoint is separate and caller-owned by design (`iroh.ts:126`), so the API must close it
explicitly.

> **Corrected during implementation.** An earlier draft of this step claimed the process would hang on `SIGTERM` without
> this. It would not: Directus does not set terminus's `useExit0`, so terminus removes its signal traps and re-raises
> the signal, which terminates the process regardless of open handles (`@godaddy/terminus/lib/terminus.js:149-152`).
> What the teardown actually buys is a _graceful_ close — peers see a QUIC close frame instead of a dead link they only
> notice when their read loop errors. Worth doing, but not load-bearing for exiting. Measured: node B exits on `SIGTERM`
> in 251 ms.

## Step 5 — CLI: `pnpm cli iroh`

Operating this is impossible without it. New `api/src/cli/commands/iroh/`:

- `key` — print a fresh base64 `IROH_SECRET_KEY` and its derived `EndpointId`.
- `ticket` — bind the configured endpoint, print its `EndpointTicket` for pasting into peers' `IROH_PEERS`.
- `status` — connect the bus and print `connectedPeers()` (`iroh.ts:139`, which exists for exactly this).

## Step 6 — the distributed-cache correction (rung 3)

**IROH_P2P.md is wrong about this and the plan is corrected here.** That doc says to generalize `redisConfigAvailable()`
into `isDistributedSetup()` at three call sites. That works at one of them and does not work at the other two.

| Call site                        | What it needs         | Verdict                                                                 |
| -------------------------------- | --------------------- | ----------------------------------------------------------------------- |
| `api/src/cache.ts:41`            | a **bus**             | ✅ a clean gate flip to `isDistributedSetup()`                          |
| `api/src/permissions/cache.ts:6` | a shared **KV store** | ❌ iroh has no KV. Needs a design change — see below                    |
| `api/src/utils/store.ts:20`      | a shared **KV store** | ⚠️ currently **has no callers** (`grep -rn 'useStore(' api/src` → none) |

The permission cache is the real one. With Redis it is a `CacheMulti`, and `packages/memory/src/cache/lib/multi.ts:36`
**hardcodes `createBus({ type: 'redis' })`** to invalidate each node's local tier. So `CacheMulti` cannot be constructed
without a Redis instance, and the iroh path falls all the way back to `type: 'local'` — peer nodes then serve stale
permissions until TTL. That is a correctness bug, not a performance one.

**Fix:** permission cache entries are derived from DB state, so every node can recompute independently. The only
requirement is that _invalidation propagates_ — which a bus does fine.

1. `CacheMulti` takes an **injected `Bus`** instead of constructing a Redis one. Redis callers pass
   `createBus({type:'redis', ...})` and behave identically.
2. Add a `local + bus` cache config: local storage, bus-propagated `clear`, no L2. The existing `CacheMultiMessageClear`
   / `origin` / `processId` machinery (`multi.ts:11-23`) already handles echo suppression and is reused unchanged.
3. `permissions/cache.ts` selects that config when `irohConfigAvailable()`.

Also verify: the `schemaChanged` subscriber at `cache.ts:43` clears `cache`, `localSchemaCache` and `memorySchemaCache`
but **never calls `clearPermissionCache()`** — the publisher at `cache.ts:114` does it locally only. Under Redis that is
covered by `CacheMulti`'s own bus; under iroh with a local-only cache, nothing clears it. Adding it to the subscriber is
a one-line belt-and-braces fix worth making regardless.

`use-lock.ts:17` and `use-counters.ts:17` stay as they are — both degrade to in-process implementations, which is
correct for the single-writer model.

## Acceptance — rung 2

Two Directus processes, **one shared SQLite file**, no Redis. Sharing the DB file is deliberate: this rung proves bus
event propagation, not replication, and the DB-replication question (IROH_P2P.md → Open Questions) stays open.

```ini
# node A — api/.env.a                    # node B — api/.env.b
PORT=8042                                PORT=8043
DB_FILENAME=./data.db                    DB_FILENAME=./data.db     # same file
IROH_SECRET_KEY=<A's key>                IROH_SECRET_KEY=<B's key>
IROH_PEERS=<ticketA>,<ticketB>           IROH_PEERS=<ticketA>,<ticketB>   # identical
IROH_RELAY_URLS=disabled                 IROH_RELAY_URLS=disabled
WEBSOCKETS_ENABLED=true                  WEBSOCKETS_ENABLED=true
```

Pass conditions, in order:

1. Both boot; each logs one connected peer.
2. WebSocket client subscribed to a collection **on B** receives the push for an item written over REST **on A**.
3. Same in the reverse direction.
4. Kill B, write on A, restart B → B reconnects. It **misses** the event written while down: fire-and-forget, same as
   Redis pub/sub. Confirm the miss rather than being surprised by it.
5. A third node with a key on nobody's list is rejected and the A↔B mesh is unaffected.
6. `SIGTERM` to either node exits cleanly within the shutdown timeout — the step-4 check.

## Out of scope

Not touched here, and not blocking: the iroh **relay** (a standalone n0 Rust binary, not implementable in this repo, and
unnecessary while `IROH_RELAY_URLS=disabled` or n0's public relays suffice), the device registry, capability
certificates, all of [P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md), all of [AUTH_NATIVE.md](./AUTH_NATIVE.md), blob
storage, and DB replication between infra peers.

## Order of work

Steps 1–4 are one unit — none of them is independently testable, and together they are what makes rung 2 runnable. Step
5 is needed to _operate_ the acceptance test, so it lands with them. Step 6 is a separate change with its own tests and
should not be mixed into the same commit.

**Do not run multi-node in production until step 6 is done.** Steps 1–5 give a working bus; step 6 is what makes the
permissions it carries correct.

## Results

Steps 1–5 are implemented. Step 6 is not.

### What was built

| File                                     | Change                                                             |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `api/src/iroh/**`                        | New — endpoint factory, memoized accessor, peer parsing, detection |
| `api/src/bus/lib/use-bus.ts`             | `iroh` branch + `destroyBus()`                                     |
| `api/src/start.ts`, `api/src/cli/run.ts` | `await initIroh()` before the dynamic server/CLI import            |
| `api/src/server.ts`                      | Bus and endpoint teardown in `onSignal`                            |
| `api/src/cli/commands/iroh/**`           | `directus iroh key` / `ticket` / `status`                          |
| `packages/env/src/constants/*`           | Seven `IROH_*` variables registered                                |
| `patches/@number0__iroh@1.1.0.patch`     | Upstream packaging fix — see below                                 |

### Upstream bug found and patched

`@number0/iroh@1.1.0` ships `"main": "iroh-js/index.js"` and `"types": "iroh-js/index.d.ts"`, **neither of which
exists** in the published package — the real entry is `index.js` at the package root. Node limps along via its legacy
directory-index fallback while printing `DEP0128 Invalid 'main' field`; Vite has no such fallback, so any vitest file
importing the package failed outright with "Failed to resolve entry". Fixed with a pnpm patch pointing both fields at
the root. Worth reporting upstream.

### Bug found while wiring it up

Resolving the logger eagerly inside `useBus()` caused **unbounded recursion**: `useLogger()` → `createLogger()` →
`getLogsStream()` → `new LogsStream()` → `useBus()` → `useLogger()`, with `_cache.logger` not yet assigned. It blew the
stack on the first CLI command run with iroh configured. The handler now resolves the logger only when an error actually
fires, and `use-bus.test.ts` has a regression test asserting `useLogger` is untouched during construction.

### Verification

| Check                                               | Result                |
| --------------------------------------------------- | --------------------- |
| `packages/memory` bus suite (rung 1)                | 45/45                 |
| `packages/memory` two-process QUIC harness (rung 1) | 6/6                   |
| New `api/src/iroh` unit tests                       | 30/30                 |
| `api/src/bus` unit tests                            | 12/12                 |
| Full `api` suite                                    | 3480 passed, 0 failed |
| `packages/env` suite                                | 76/76                 |
| Typecheck of every touched file                     | clean                 |
| eslint + prettier                                   | clean                 |

Rung 2 — two nodes on one SQLite file, no Redis, relays disabled:

| #   | Check                                                              | Result |
| --- | ------------------------------------------------------------------ | ------ |
| 1   | REST write on A → WebSocket push on B                              | ✅     |
| 2   | REST write on B → WebSocket push on A                              | ✅     |
| 3   | Update on A → update push on B                                     | ✅     |
| 4   | B killed, A writes, B restarts → no replay, then fresh writes flow | ✅     |
| 5   | Unauthorized node C receives nothing; A↔B unaffected              | ✅     |
| 6   | `SIGTERM` → clean exit (251 ms); the other node keeps serving      | ✅     |

### Step 6 is not optional, and rung 2 demonstrated why

Creating a collection on A left node B unable to serve a subscription to it: B's schema cache never learned about it,
because `api/src/cache.ts:41` gates the `schemaChanged` subscription on `redisConfigAvailable()`, which is false under
iroh. B only picked it up after a restart. The same gate leaves the permission cache stale on peer nodes.

This is the correctness issue described in step 6 above, now observed rather than predicted. **Do not run multi-node in
production until step 6 lands.**

## Cleanup pass

A four-angle quality review (reuse / simplification / efficiency / altitude) ran over the implementation. What it
changed:

### The one that mattered: the native addon loaded in every process

`@number0/iroh` is a NAPI addon. The original `api/src/iroh/index.ts` barrel re-exported `createEndpoint` and
`parsePeers` as **value** bindings, both of which value-import the addon — and `use-bus.ts` imports that barrel, while
`cache.ts` imports `useBus` at module scope. So merely reaching `initIroh` dlopened the binary in **every API and CLI
process, configured or not**. Measured on a 16-core machine:

|            | baseline node | after the addon loads |
| ---------- | ------------- | --------------------- |
| RSS        | 46.0 MB       | 55.9 MB               |
| OS threads | 7             | 23                    |

That is one tokio worker per core, permanently, for a transport the overwhelming majority of deployments do not use.

Fixed by making the load lazy behind the config check: the barrel now exports only `use-endpoint.js` and
`iroh-config-available.js`, and `initIroh()` `await import()`s `create-endpoint.js` / `peers.js` **after** its
`irohConfigAvailable() === false` early return. The two CLI commands that used the addon directly (`key.ts`,
`ticket.ts`) import it inside their action rather than at module scope, since `cli/index.ts` loads every command
eagerly. Verified both ways: unconfigured → addon absent from `process.report().sharedObjects`; configured → present and
the endpoint binds.

### `destroy()` moved onto the `Bus` interface

`destroyBus()` used a duck-typed `destroy?.()` cast, justified by a comment claiming only iroh holds resources past its
usefulness. That was wrong: `BusRedis` creates its own subscriber connection via `config.redis.duplicate()`
(`redis.ts:25`) and **nothing ever quit it**. `destroy()` is now on the `Bus` interface, defaulted on `BusChannels`
(drop handlers), and overridden by `BusRedis` to also `quit()` the connection it opened — fixing a pre-existing leak the
iroh work merely made visible. Both casts in the API are gone.

### The ALPN is no longer written twice

`'directus/bus/0'` existed independently in `packages/memory/src/bus/lib/iroh.ts` and
`api/src/iroh/lib/create-endpoint.ts`, and `IROH_ALPN` was read at two call sites that must agree exactly — a mismatch
makes `acceptNext()` silently never yield, with nothing in the logs. `DEFAULT_ALPN` is now exported from
`@directus/memory` and imported on the API side.

### Smaller

- `_cache.endpoint` + `_cache.peers` collapsed into one `IrohState | undefined`, so "both or neither" is structural
  rather than a convention spread across four call sites.
- Shutdown runs the iroh teardown concurrently with `database.destroy()` (ordered internally). Measured `SIGTERM` with
  the peer alive: **251 ms → 102 ms**.
- `directus iroh status` polls and returns as soon as the mesh is complete instead of always sleeping 5 s.
- `createEndpoint` takes one `env` snapshot and threads it to its helpers instead of re-resolving `useEnv()` three
  times.

### A bug the cleanup surfaced

`directus iroh status` counted **this node's own id** among the peers it expected to reach, so it could never report
success — `IROH_PEERS` is meant to be identical on every node, and `BusIroh` filters its own address internally
(`iroh.ts:96`) while the status command did not. Now filtered the same way. Confirmed against a live node:
`1 of 1 peers connected`, exit 0, 2.2 s.

### Deliberately skipped

- **Extracting a shared `prefixConfigAvailable()`** for `irohConfigAvailable` / `redisConfigAvailable`. Six lines of a
  well-understood convention, and the house pattern is self-contained per-service modules.
- **`toArray()` instead of the manual array coercion.** `TYPE_MAP` already declares both variables as `'array'`, so it
  would swap one form of defensiveness for another.
- **Making `BusConfigIroh.endpoint` accept a `Promise<Endpoint>`** so `initIroh()` and the dynamic imports could
  disappear entirely. This is the right long-term shape — see the limitation below — but it means moving `BusIroh`'s
  constructor work into an async start path, which changes `publish()` behaviour during the bind window and would
  invalidate the rung 2 verification. Worth doing deliberately, not as a cleanup.

## Known limitation — embedded use

`api/src/index.ts` (`export { createApp }`, the package `main`) does **not** call `initIroh()`, and it statically
imports `app.js` → `cache.js` → `useBus()`. So with `IROH_*` set, `import '@directus/api'` throws during the import
itself:

```
Iroh endpoint has not been initialized. `initIroh()` must be awaited during startup
```

Exporting `initIroh` from `index.ts` would not help — the throw happens while that module's own imports are being
evaluated. The workaround is to initialize through the subpath first (`package.json` exports `'./*': './dist/*.js'`):

```js
const { initIroh } = await import('@directus/api/iroh/index');
await initIroh();
const { createApp } = await import('@directus/api');
```

The real fix is the `Promise<Endpoint>` change in "Deliberately skipped" above, which removes the ordering contract
altogether. Until then this affects embedded importers only — `cli.js start` and `pnpm dev` both initialize correctly.
