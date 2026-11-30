# @directus/local-first

Generates local-first SQLite schemas and TypeScript types from a Directus schema snapshot. Each field's
`directus_fields.sync` setting names the targets (such as `app` or `admin`) whose local database gets that column. See
[LOCAL_FIRST_SCHEMA.md](../../LOCAL_FIRST_SCHEMA.md) for the rules.

## Vite plugin

```ts
// vite.config.ts
import { localFirst } from '@directus/local-first/vite';

export default defineConfig({ plugins: [localFirst({ target: 'app', out: 'src/lib/db/generated' }), sveltekit()] });
```

Generates the files from the running Directus on every dev start and build (a build fails when Directus can't be
reached), and regenerates them while the dev server runs whenever the target's `schema_hash` changes (polled every
`interval` ms, default 3000). `url` and `token` default to `PUBLIC_DIRECTUS_URL` and `DIRECTUS_TOKEN` from the app's
`.env`. The generated files are never committed.

## CLI

```sh
DIRECTUS_TOKEN=… directus-local-first --target app --out src/lib/db/generated \
  [ --url https://cms.example.org  |  --snapshot ./directus/snapshot.json ]
  [--check]
```

`--url` (default `$PUBLIC_DIRECTUS_URL`) sends the token in `DIRECTUS_TOKEN` (or `--token`, which overrides it) as a
Bearer token. Prefer the environment variable: it keeps the token out of argv and shell history. `--snapshot` is for
offline use or CI from a file.

Writes `schema.json` (the projected schema and its hash), `schema.ts` and `schema.sql`, only when their content changed.
`--check` writes nothing and exits 1 if any file would change. Projection errors exit 1; warnings are printed.

## API

```ts
import { emitSqlite, emitTypeScript, hashSchema, projectSchema } from '@directus/local-first';

const { schema, issues } = projectSchema(snapshot, 'app');
const hash = await hashSchema(schema);
const ts = emitTypeScript(schema, hash);
const sql = emitSqlite(schema, hash);
```

Everything but the CLI and the Vite plugin is isomorphic: it runs in Node and in the browser.

## Sync

In a client, `migrate` brings the local database up to the generated schema, and `createSync` pulls the rows into it and
pushes local writes back. See [LOCAL_FIRST_SYNC.md](../../LOCAL_FIRST_SYNC.md#client-directuslocal-first-sync).

```ts
import { createSync, type LocalSchema, migrate } from '@directus/local-first';
import generated from './generated/schema.json';

const schema = generated.schema as LocalSchema;
await migrate(db, schema, generated.schema_hash);

const sync = createSync({ db, schema, url, token: () => auth.token });
const report = await sync.pull(); // pull again at once when report.resynced
```

## Browser (sqlite-wasm)

`@directus/local-first/sqlite-wasm` adapts a database from the official
[@sqlite.org/sqlite-wasm](https://www.npmjs.com/package/@sqlite.org/sqlite-wasm) build to the `db` above. Install that
package next to this one: this one takes no dependency on it. In a SvelteKit app, open the database in a web worker
(from `new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`):

```ts
// src/lib/db/worker.ts
import sqlite3InitModule from '@sqlite.org/sqlite-wasm';
import { createSync, type LocalSchema, migrate } from '@directus/local-first';
import { fromSqliteWasm } from '@directus/local-first/sqlite-wasm';
import generated from './generated/schema.json';

const sqlite3 = await sqlite3InitModule();
const db = fromSqliteWasm(new sqlite3.oo1.OpfsDb('/mydb.sqlite3'));

const schema = generated.schema as LocalSchema;
await migrate(db, schema, generated.schema_hash); // turns foreign keys off itself

const sync = createSync({ db, schema, url, token: () => auth.token });
await sync.pull();
```

OPFS needs the page to be cross-origin isolated, so the server must send `Cross-Origin-Opener-Policy: same-origin` and
`Cross-Origin-Embedder-Policy: require-corp` headers, in development and production alike.

## Writes

`write` changes the local row at once and queues the change in the `_outbox` table. `push` sends the queue through the
items API. Pulls leave rows with a queued write alone.

```ts
const id = crypto.randomUUID();
await sync.write('notes', 'create', id, { title: 'Draft' });
await sync.write('notes', 'update', id, { title: 'Final' });
await sync.write('notes', 'delete', otherId);

const { sent, failed, pending, droppedFields } = await sync.push();

for (const entry of await sync.failed()) {
	console.warn(entry.collection, entry.key, entry.error);
	await sync.discard(entry.id);
}
```

Collections created offline need a uuid primary key: a create is rejected when the key is an `integer` or `bigInteger`.
`push` stops at a network error, 401, 408, 429 or 5xx and retries on the next call. Any other 4xx marks the write as
failed and restores the row from the server.

## End-to-end test

`pnpm --filter @directus/local-first run e2e` runs the whole round trip against a throwaway API: it bootstraps a sqlite
Directus on a local port (`E2E_PORT`, default 8077; set it when the default is busy), seeds collections, data and a
limited reader user through the REST API, generates the schema with the built CLI, and drives a local `node:sqlite`
database through pull, write and push. The env file, database and generated schema live in a temp directory that is
always removed; the API is always stopped. It needs the api and this package built first (`pnpm install`, then
`pnpm --filter @directus/api build && pnpm --filter @directus/local-first build`, or a full `pnpm build`), and nothing
else.
