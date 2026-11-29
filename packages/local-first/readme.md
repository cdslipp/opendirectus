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

In a client, `migrate` brings the local database up to the generated schema, and `createSync` pulls the rows into it.
See [LOCAL_FIRST_SYNC.md](../../LOCAL_FIRST_SYNC.md#client-directuslocal-first-sync).

```ts
import { createSync, type LocalSchema, migrate } from '@directus/local-first';
import generated from './generated/schema.json';

const schema = generated.schema as LocalSchema;
await migrate(db, schema, generated.schema_hash);

const sync = createSync({ db, schema, url, token: () => auth.token });
const report = await sync.pull(); // pull again at once when report.resynced
```
