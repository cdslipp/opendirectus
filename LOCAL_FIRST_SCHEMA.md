# Local-first schema: one source of truth in Directus

Every client of this fork keeps its data in a local SQLite database: the end-user SvelteKit app/PWA, and the Tauri admin
app (the community node of [P2P_COMMUNITY_NODES.md](./P2P_COMMUNITY_NODES.md)). This doc covers how those local schemas
are **generated from Directus**, never written by hand, so they can't drift from it.

> Companion to [IROH_P2P.md](./IROH_P2P.md) (tiers), [P2P_PROTOCOL.md](./P2P_PROTOCOL.md) (the `directus/p2p/0` wire
> format, which carries this schema) and [P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md).

> **Status — 2026-11-29.** Built: the `sync` field setting, `@directus/local-first` (projection, generator CLI and Vite
> plugin, client `migrate`) and the projected p2p export. See [Order of work](#order-of-work) and, for moving rows,
> [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md).

## The rule

**Directus is the schema.** Every local-first table and column is a projection of a Directus collection and field. A
client never adds a column Directus doesn't have, and it never needs a hand-written type file. The generated files come
straight from the running Directus on every dev start, build and type check, and follow its schema while the dev server
runs. They're never committed, so there's nothing to go stale. A reachable Directus is required for every build.

Each field says which apps it reaches with a new field-level setting, `sync`:

```
directus_fields.sync = "app,admin"     -- this field is in the app/PWA schema and the Tauri admin schema
directus_fields.sync = "admin"         -- Tauri admin app only
directus_fields.sync = NULL            -- server only (the default)
```

A **target** is a named app schema. There are two to start, but the names are free-form, so a third app is a new string,
not a code change:

| Target  | Who                                | Local DB              | Data arrives over                                       |
| ------- | ---------------------------------- | --------------------- | ------------------------------------------------------- |
| `app`   | end users: the SvelteKit app / PWA | SQLite (wasm, OPFS)   | HTTPS / WebSocket from Directus, under the user's token |
| `admin` | org-run Tauri app (community node) | SQLite (native, Rust) | iroh `directus/p2p/0` from Directus or other nodes      |

Browsers can't speak iroh (no wasm build, see IROH_P2P.md), so the PWA syncs over HTTPS. Keeping SQLite on both sides
means one schema format, one set of generated types, and the same migration rule everywhere.

## `sync` is shape, not permission

This is the line that keeps the design safe. Treat any change that blurs it as a security bug.

- `sync` decides **which columns exist** in a target's local database.
- It **grants no read access.** What lands in those columns is still decided by the existing mechanisms:
  - `app`: Directus permissions. The client reads through the normal API with its user's token, so a row or field the
    user can't read never arrives. The local column stays `NULL`.
  - `admin` over p2p: the collection must also be in `P2P_PUBLIC_COLLECTIONS` (public-read tier), and the exporter sends
    **only** the fields in the p2p target. That's narrower than today's `select('*')`, so turning this on can only
    shrink what leaves the server.
- Fields that must never leave the server can't be synced, whatever the flag says. The projection drops `hash` fields
  (password hashes) and every `directus_*` collection, and reports them as errors.

## Directus side: the `sync` field setting

Modelled on upstream's field-level `searchable` (commit `f133888fcd`). Same layers, same shape:

| Layer                                                                          | Change                                                                    |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| `api/src/database/migrations/20251012B-add-field-sync.ts`                      | `directus_fields.sync`, nullable string (CSV), default `NULL`             |
| `packages/system-data/src/fields/fields.yaml`                                  | `sync` with `special: [cast-csv]`, hidden, like `special`                 |
| `packages/types/src/fields.ts` `FieldMeta`                                     | `sync: string[] \| null`                                                  |
| `packages/types/src/schema.ts` `FieldOverview` + `api/src/utils/get-schema.ts` | `sync: string[]` (empty when unset), for runtime use by the p2p exporter  |
| `app/.../field-detail-advanced/field-detail-advanced-field.vue` + `en-US.yaml` | "Sync to" tags input with presets `app`, `admin`; hidden for alias fields |

Because it's an ordinary `directus_fields` column, it rides everything Directus already does with field meta for free:
`GET /fields`, `/schema/snapshot`, `/schema/diff`, `/schema/apply` and `directus schema snapshot|apply`. Schema
promotion between instances carries the flag along, and nothing else has to know about it.

Target names match `^[a-z][a-z0-9_-]{0,31}$`.

## The projection

`@directus/local-first` (`packages/local-first`) is a small package, pure, isomorphic and dependency-free. It turns a
Directus schema snapshot into one target's local schema:

```ts
projectSchema(snapshot: Snapshot, target: string): { schema: LocalSchema; issues: ProjectionIssue[] }
```

Rules, all deterministic:

1. A collection is in the target iff at least one of its fields has `target` in `meta.sync`. There's no separate
   collection flag, because there'd be nothing for it to decide.
2. Its primary key is always included, flagged or not. A row without its key can't be synced.
3. Fields without a column are skipped: `type: 'alias'` (o2m, m2m, m2a, groups, presentation) and `unknown`. Flagging
   one produces a `warning` issue.
4. `hash` fields and `directus_*` collections are never included. Flagging one produces an `error` issue.
5. A many-to-one field is a plain column holding the foreign key. If the related collection is in the target too, the
   column gets `references`; if not, it stays a bare value and produces a `warning` issue.
6. Collections are sorted by name. Fields are sorted with the primary key first, then by name. The output is stable
   under reordering in the Data Model UI.
7. Singletons are tables like any other (one row).

```ts
type LocalSchema = {
	version: 1;
	target: string;
	collections: LocalCollection[];
};

type LocalCollection = {
	collection: string; // Directus collection name = table name
	primary: string; // primary key field
	singleton: boolean;
	fields: LocalField[];
};

type LocalField = {
	field: string; // = column name
	type: Type; // the Directus type, never translated in the JSON
	nullable: boolean;
	primary: boolean;
	default: string | number | boolean | null; // literal defaults only; DB functions (now(), uuid) -> null
	references: { collection: string; field: string } | null; // m2o target, only when it's in the target too
};

type ProjectionIssue = { level: 'error' | 'warning'; collection: string; field?: string; message: string };
```

`hashSchema(schema)` is the SHA-256 of `canonicalJson(schema)` (recursively sorted keys, the same canonicalisation as
`api/src/p2p/lib/sign.ts`). A client keeps the hash it built its tables from and compares it with the server's to know
when to migrate.

### Type mapping

| Directus type                           | SQLite column | TypeScript         | Note                                       |
| --------------------------------------- | ------------- | ------------------ | ------------------------------------------ |
| `string`, `text`, `uuid`                | `TEXT`        | `string`           |                                            |
| `integer`                               | `INTEGER`     | `number`           |                                            |
| `bigInteger`                            | `INTEGER`     | `number \| string` | the API returns a string past 2^53         |
| `float`                                 | `REAL`        | `number`           |                                            |
| `decimal`                               | `TEXT`        | `string`           | exact; the API returns decimals as strings |
| `boolean`                               | `INTEGER`     | `boolean`          | stored 0/1                                 |
| `date`, `time`, `dateTime`, `timestamp` | `TEXT`        | `string`           | ISO 8601, as the API returns it            |
| `json`                                  | `TEXT`        | `unknown`          | JSON text                                  |
| `csv`                                   | `TEXT`        | `string[]`         | JSON array text, matching the API's array  |
| `geometry`, `geometry.*`                | `TEXT`        | `unknown`          | GeoJSON text                               |
| `binary`                                | `BLOB`        | `Uint8Array`       |                                            |

`nullable` adds `| null` in TypeScript and drops `NOT NULL` in SQL. A primary key is `PRIMARY KEY` and never null.
Foreign keys become `REFERENCES`, but clients run SQLite with `foreign_keys` **off**. Rows arrive in any order during
sync, and permissions may hide the parent.

## Generated output

`emitTypeScript(schema)` and `emitSqlite(schema)` turn a `LocalSchema` into files. The Vite plugin and the CLI write
three, gitignored:

```
src/lib/db/generated/
  schema.json   # the LocalSchema plus its hash: the contract the app is built with
  schema.ts     # one interface per collection + `export interface Schema { ... }`
  schema.sql    # CREATE TABLE IF NOT EXISTS ... for every collection
```

`schema.ts` is shaped so the Directus SDK accepts it directly. `createDirectus<Schema>(url)` types the REST calls the
sync engine makes, which means one set of types for both the network and the local DB:

```ts
// generated by @directus/local-first from Directus — do not edit. target: app, hash: 3f2a…
export interface Articles {
	id: number;
	author: number | null; // m2o -> authors.id
	published_on: string | null;
	title: string;
}

export interface Schema {
	articles: Articles[];
	settings: Settings; // singleton
}
```

Files are written only when their content changes, so a no-op run touches nothing and Vite doesn't rebuild.

### Vite plugin

```ts
// vite.config.ts
import { localFirst } from '@directus/local-first/vite';

export default defineConfig({
	plugins: [localFirst({ target: 'app', out: 'src/lib/db/generated' }), sveltekit()],
});
```

`localFirst({ target, out, url?, token?, interval? })`. `url` and `token` default to `PUBLIC_DIRECTUS_URL` and
`DIRECTUS_TOKEN`, read with Vite's `loadEnv` for the current mode, so they live in the app's `.env`. `DIRECTUS_TOKEN` is
a static admin token; it has no `PUBLIC_` prefix, so it never reaches the browser.

- **Every dev start and build** (`buildStart`) fetches `GET /schema/snapshot` and writes the files that changed. The
  build fails, with a message that says why, when Directus can't be reached, the token is missing, or the projection has
  `error` issues. `warning` issues are logged once per schema change.
- **While the dev server runs** it polls `GET /local-first/:target/changes` every `interval` ms (default 3000) and
  compares `schema_hash` with the generated hash. On a difference it regenerates, and Vite reloads the page. A Directus
  that stops answering is logged once, not on every poll.

An app that's already deployed keeps syncing when the server's schema moves on: `pull` reports `schemaChanged` and the
next build catches up. See [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md#rest-get-local-firsttargetchanges).

### CLI

```sh
DIRECTUS_TOKEN=… directus-local-first --target app --out src/lib/db/generated \
  [ --url https://cms.example.org  |  --snapshot ./directus/snapshot.json ]
  [--check]
```

The same generation as the plugin, for type checks and anything that runs outside Vite.

- `--url` fetches `GET /schema/snapshot` with the token in `DIRECTUS_TOKEN` as a Bearer token (admin-only in Directus;
  use a dedicated, static admin token kept in the app's CI secrets, never shipped to the client). It defaults to
  `PUBLIC_DIRECTUS_URL`. `--token` overrides the token, but the environment variable keeps it out of argv and shell
  history.
- `--snapshot` reads a file from `directus schema snapshot --format json`, for offline use or CI from a file only. The
  model is live generation; a snapshot file is a copy that can lag behind Directus.
- `--check` writes nothing and exits 1 if any file would change.
- `error` issues fail the run (exit 1); `warning` issues are printed.

`svelte-check` needs the files before it can type-check, so a SvelteKit app's `check` generates them first, with the
`.env` loaded the way Vite loads it:

```jsonc
// package.json
"scripts": {
	"check": "node --env-file-if-exists=.env node_modules/@directus/local-first/dist/bin.js --target app --out src/lib/db/generated && svelte-kit sync && svelte-check"
}
```

## Decentralized: the schema travels with the data

A community node can't call `/schema/snapshot`. It may never reach the primary at all, only another node. So the
`directus/p2p/0` manifest carries the projection for the p2p target, signed like everything else (see
[P2P_PROTOCOL.md](./P2P_PROTOCOL.md#1-handshake-hello--manifest)):

```jsonc
{
	"type": "manifest",
	"version": 1,
	"generated_at": "…",
	"schema": { "version": 1, "target": "admin", "collections": [ … ] }, // LocalSchema
	"schema_hash": "3f2a…",
	"collections": [{ "name": "articles", "primary_key": "id", "latest_seq": 42 }],
	"auth": { … }
}
```

- A node creates and migrates its tables from `manifest.schema`, the same way the PWA does from `schema.json`. The Rust
  node and the TypeScript generator share one format and one set of rules.
- Snapshots and deltas carry only the projected fields. A node that receives a field it doesn't know ignores it, so a
  new field never breaks an older node.
- Because the manifest is signed by the root key, a node relayed through another node still knows the schema is genuine.
  That answers P2P_COMMUNITY_NODES.md's open question on how a node learns about new fields.
- The exporter replicates `P2P_PUBLIC_COLLECTIONS ∩ collections in the target`. The target is `P2P_SYNC_TARGET` (default
  `admin`). A public collection with no synced fields is not exported, and the API logs a warning.

## Migrating a local database

The local database is a replica of server data, so migration can be blunt and still safe:

1. Compare the local schema hash with the new one. If they're equal, there's nothing to do.
2. Diff per table: new tables → `CREATE TABLE`, new columns → `ALTER TABLE … ADD COLUMN`. Both are cheap and keep the
   data.
3. Anything else in a table (dropped or retyped column, changed primary key, nullability tightened) → drop and recreate
   **that table**, then resync it from cursor 0. The server has the data, so nothing is lost.
4. Store the new hash.

The one thing a client holds that the server doesn't is **pending local writes**. Those live in an outbox table
(`_outbox`, outside the projection), which migration never touches. On replay, a field that no longer exists is removed
from the pending write and reported, never dropped silently. A write to a collection that no longer exists is marked
failed. See [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md#client-directuslocal-first-sync) for the outbox and the rest of
the client.

Reserved table names in a local database: `_meta` (schema hash, cursors), `_outbox`. Directus collections can't start
with `_`, so they can't collide.

## Client: applying a schema

`migrate` applies a `LocalSchema` to a local database by the rules above:

```ts
const report = await migrate(db, schema, hash); // schema and hash as in schema.json
```

`db` is a `SqlDriver`, the only thing a platform has to provide (sqlite-wasm, Tauri's SQL plugin, `node:sqlite`):

```ts
interface SqlDriver {
	exec(sql: string, params?: unknown[]): Promise<void>;
	all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}
```

Every call must run on the same connection, so that the transaction covers them all, and `foreign_keys` must be off. In
Tauri, wrap a single dedicated connection with `foreign_keys` off. Do not apply `schema.sql` by hand before `migrate`,
because a table that already exists is left as it is. Run `migrate` from one place, and in the browser hold a
`navigator.locks` lock around it.

If `hash` matches the stored one, nothing happens. Otherwise `planMigration(stored, schema)` lists the steps
(`create_table`, `add_column`, `recreate_table`, `drop_table`), and they run in one transaction together with the new
hash. A failure rolls all of it back. Every step deletes its collection's cursor. The report is
`{ changed, steps, resync }`, where `resync` names each collection with any step other than `drop_table`: it has to redo
its [initial sync](./LOCAL_FIRST_SYNC.md#initial-sync-get-local-firsttargetrowscollection). Rows that `add_column` kept
are upserted.

State lives in `_meta (key TEXT PRIMARY KEY, value TEXT)`. No other table starting with `_` is touched.

| Key                   | Value                                                              |
| --------------------- | ------------------------------------------------------------------ |
| `schema_hash`         | hash of the applied schema                                         |
| `schema`              | the applied `LocalSchema` as JSON                                  |
| `cursor:<collection>` | the collection's sync cursor, deleted by any migration step for it |
| `server_schema_hash`  | `schema_hash` of the last accepted `changes` response              |
| `permissions_hash`    | its `permissions_hash`; a new value deletes every cursor           |

## Known gaps (accepted for v1)

- **The change index is written after commit, outside the item transaction.** If the process dies between a DB commit
  and the `directus_sync_log` append, that change is never replicated. Recovery is a full resync. A later fix is a
  manifest `epoch` that a node compares to trigger one, or appending the log row inside the write transaction.
- **Snapshots are one frame** (64 MiB cap). A large collection needs a chunked snapshot. That's a protocol change, owned
  by P2P_PROTOCOL.md.
- **`/schema/snapshot` needs an admin token.** That's fine for builds and CI. The dev-time poll reads `schema_hash` from
  `/local-first/:target/changes` with the same token; a deployed PWA learns of a change from the same field in its pulls
  (`schemaChanged`).
- **Every build needs a reachable Directus.** Accepted: the schema has one source. `--snapshot` covers the rare build
  that can't reach one.
- **Drizzle / Kysely output.** `emitSqlite` and `emitTypeScript` cover the SDK and raw SQL. A Drizzle `sqlite-core`
  emitter is a small follow-up on the same `LocalSchema`, if the app wants an ORM.

## Order of work

1. ✅ `sync` field setting (migration, system-data, types, `get-schema`, app UI).
2. ✅ `@directus/local-first`: `projectSchema`, `hashSchema`, `emitTypeScript`, `emitSqlite`, CLI with `--check`, and
   the Vite plugin that generates live from Directus (`@directus/local-first/vite`).
3. ✅ p2p exporter: fix the snapshot/subscribe race (below), then export the projection (fields + manifest schema).
4. ✅ P2P_PROTOCOL.md: document `schema` / `schema_hash` in the manifest.
5. ✅ Client sync over REST (cursor pull and outbox): [LOCAL_FIRST_SYNC.md](./LOCAL_FIRST_SYNC.md).
6. Later: WebSocket nudge, public schema-hash endpoint, chunked snapshots, Drizzle emitter.

### Found in review: snapshot/subscribe race in `P2PServer` (fixed 2026-11-29)

`api/src/p2p/lib/server.ts` reads `latestSeq` and `readAll` in parallel and only subscribes the session after sending
the snapshot. Two ways to lose a write:

- `latestSeq` returns S after a write W (seq S) is logged, but `readAll` ran before W committed. The snapshot claims seq
  S but lacks W. The node never asks for S again, so **W is lost for good**.
- A write logged while the snapshot is being sent is broadcast before the session subscribes, so it never reaches the
  node until it reconnects.

The fix: subscribe first and buffer live deltas, read `latestSeq`, **then** `readAll`. Send the snapshot, then flush
buffered deltas with `seq > S`. Do the same for cursor catch-up: subscribe, `readSince`, then drop buffered deltas
already sent. Deltas are idempotent upserts, so a duplicate is harmless and a gap is not.
