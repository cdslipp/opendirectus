# @directus/local-first

Generates local-first SQLite schemas and TypeScript types from a Directus schema snapshot. Each field's
`directus_fields.sync` setting names the targets (such as `app` or `admin`) whose local database gets that column. See
[LOCAL_FIRST_SCHEMA.md](../../LOCAL_FIRST_SCHEMA.md) for the rules.

## CLI

```sh
directus-local-first --target app --out src/lib/db/generated \
  ( --url https://cms.example.org --token $DIRECTUS_SCHEMA_TOKEN  |  --snapshot ./directus/snapshot.json )
  [--check]
```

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
