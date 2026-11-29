# @directus/local-first

Generates local-first SQLite schemas and TypeScript types from a Directus schema snapshot. Each field's
`directus_fields.sync` setting names the targets (such as `app` or `admin`) whose local database gets that column. See
[LOCAL_FIRST_SCHEMA.md](../../LOCAL_FIRST_SCHEMA.md) for the rules.

## CLI

```sh
DIRECTUS_TOKEN=… directus-local-first --target app --out src/lib/db/generated \
  ( --url https://cms.example.org  |  --snapshot ./directus/snapshot.json )
  [--check]
```

`--url` sends the token in `DIRECTUS_TOKEN` (or `--token`, which overrides it) as a Bearer token. Prefer the environment
variable: it keeps the token out of argv and shell history.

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

Everything but the CLI is isomorphic: it runs in Node and in the browser.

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
