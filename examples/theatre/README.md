# Theatre: a local-first SvelteKit example

A small theatre database — venues, people, shows, their cast and crew, and performances — as a SvelteKit app that keeps
everything in SQLite in the browser and syncs with this fork's Directus. It's a cut-down version of the Performing Arts
Commons backstage model (`~/Work/dev/pac/packages/domain/src/types.ts`), and its job is to show the whole local-first
loop in one place:

- the Directus field flag `sync: ["app"]` decides which columns reach the app
  ([LOCAL_FIRST_SCHEMA.md](../../LOCAL_FIRST_SCHEMA.md));
- `directus-local-first` generates the app's `schema.ts` / `schema.json` / `schema.sql` from Directus, in `prebuild`;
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
    lib/db/generated/  schema.json, schema.ts, schema.sql: generated, committed, never edited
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
