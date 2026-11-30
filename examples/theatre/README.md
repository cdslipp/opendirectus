# Theatre: a local-first SvelteKit example

A small theatre database — venues, people, shows, their cast and crew, and performances — as a SvelteKit app that keeps
everything in SQLite in the browser and syncs with this fork's Directus. It's a cut-down version of the Performing Arts
Commons backstage model (`~/Work/dev/pac/packages/domain/src/types.ts`), and its job is to show the whole local-first
loop in one place:

- the Directus field flag `sync: ["app"]` decides which columns reach the app
  ([LOCAL_FIRST_SCHEMA.md](../../LOCAL_FIRST_SCHEMA.md));
- the `@directus/local-first/vite` plugin generates the app's `schema.ts` / `schema.json` / `schema.sql` from the
  running Directus on every dev start and build, and regenerates them while `vite dev` runs when the schema changes;
- `@directus/local-first` runs `migrate`, `pull`, `write` and `push` against SQLite in a web worker
  ([LOCAL_FIRST_SYNC.md](../../LOCAL_FIRST_SYNC.md));
- permissions decide which rows arrive: a guest sees published shows only, a signed-in member sees drafts too.

## Layout

```
examples/theatre/
  directus/            the backend: schema snapshot, seed data, permissions, dev scripts
    snapshot.json      `directus schema snapshot --format json`, with the sync flags
    seed.json          the demo data
    setup.sh           fresh local Directus: bootstrap, schema apply, seed, roles
    start.sh           run it (port 8056)
  src/                 the SvelteKit app
    lib/db/generated/  schema.json, schema.ts, schema.sql: generated from Directus, gitignored, never edited
    lib/db/worker.ts   the SQLite web worker (sqlite-wasm, OPFS SAH pool VFS)
    lib/db/client.ts   main-thread SqlDriver that talks to the worker, plus createSync
    lib/auth.ts        Directus login, token kept for offline use
```

## Data model

Every collection uses a **uuid primary key**: rows created offline need a key before the server has seen them. Every
field below is flagged `sync: ["app"]` unless marked _server only_.

| Collection     | Fields                                                                                                                                                                             |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `venues`       | `id`, `name`, `slug`, `city`, `capacity` (integer), `address` (text), `description` (text)                                                                                         |
| `people`       | `id`, `full_name`, `slug`, `pronouns`, `bio` (text); `email` _server only_                                                                                                         |
| `shows`        | `id`, `title`, `slug`, `status` (`draft` \| `published`), `description` (text), `opening_date` (date), `closing_date` (date), `venue` → `venues`; `budget` (decimal) _server only_ |
| `show_credits` | `id`, `show` → `shows`, `person` → `people`, `role`, `department` (`Cast` \| `Creative` \| `Production`), `billing_order` (integer)                                                |
| `performances` | `id`, `show` → `shows`, `starts_at` (dateTime), `venue` → `venues` (optional override), `sold_out` (boolean), `notes` (text)                                                       |

`shows` is PAC's `projects` and `performances` is its `events`, renamed for a theatre audience.

## Who sees what

| Role     | Reads                                                                  | Writes                                                           |
| -------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Public   | venues, people; shows, credits and performances of **published** shows | nothing                                                          |
| `member` | everything, drafts included                                            | update shows; create, update and delete credits and performances |

`email` and `budget` are never synced to anyone, whatever their role: they're not flagged.

## Run it

```sh
pnpm --filter @directus/api build && pnpm --filter @directus/local-first build   # from the repo root, once
examples/theatre/directus/setup.sh     # fresh local Directus with schema, seed data and a member user
examples/theatre/directus/start.sh     # API on http://localhost:8056
pnpm --filter theatre dev              # app on http://localhost:5173
```

Sign in as `member@example.com` / `member-password`, or browse as a guest.

## The schema comes from the running Directus

`setup.sh` also writes the app's `.env` (see `.env.example`): `PUBLIC_DIRECTUS_URL`, and `DIRECTUS_TOKEN`, the static
admin token that reads `/schema/snapshot`. The token has no `PUBLIC_` prefix, so it never reaches the browser.

- `pnpm dev` and `pnpm build` generate `src/lib/db/generated/` first, and fail with a clear message when Directus can't
  be reached or the projection has errors. A reachable Directus is required for every build.
- While `pnpm dev` runs, the plugin checks the target's `schema_hash` every 3 seconds. Flag a new field `sync: app` in
  the Data Model and the files are regenerated and the page reloads.
- `pnpm check` generates the files from Directus the same way, then type-checks against them.
- `pnpm test` needs no server: it projects `directus/snapshot.json` itself.

An app that was built from an older schema keeps syncing the fields it knows; the sync status shows "Update available"
until it's rebuilt.
