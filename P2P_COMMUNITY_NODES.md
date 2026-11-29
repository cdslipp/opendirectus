# Community Nodes — self-hosted Tauri superpeers

A **community node** is a Tauri desktop app that a trusted organization installs on an ordinary office machine. It runs
in the background, joins the iroh mesh, keeps a replica of the network's shareable data, and serves that data when the
primary Directus server is unreachable. It is meant to be a zero-ops "DIY server": install, pair, forget.

> Companion to [IROH_P2P.md](./IROH_P2P.md) (transport and tier model), [P2P_TRUST_LAYER.md](./P2P_TRUST_LAYER.md)
> (capability certificates) and [AUTH_NATIVE.md](./AUTH_NATIVE.md) (device keys). First consumer: Performing Arts
> Commons — see `~/Work/dev/pac/docs/plans/community-nodes.md`.

> **Status — 2026-09-29.** Vision and planning only; nothing implemented. This doc **revises** the tier model in
> IROH_P2P.md: the Tauri desktop app is now a community node, not a per-user client (see
> [What this changes](#what-this-changes-in-the-existing-plan)).

## The idea

- **Directus runs on a server** and stays the primary: the only place schema lives, the authoritative writer, and the
  certificate authority.
- **Community nodes run in Tauri apps** on desktop machines at member organizations. They are secondary servers: each
  one holds a replica and peers with the primary and with the other nodes over iroh.
- **If the Directus server fails, data can still be read from whichever community nodes are online.** The more
  organizations run a node, the more resilient the network.
- **The Tauri app is not for general users.** End users keep using web apps. The Tauri app is infrastructure that an
  organization runs for the network, packaged so that a non-technical office can do it.

### "The relay is like the Directus server"

People often picture the primary as the hub that everything connects through, which is what an iroh relay sounds like.
In this design, the **primary Directus server plays the hub role** (authoritative source, CA, always-on superpeer). The
actual **iroh relay** (NAT traversal only; sees ciphertext only) **stays hosted separately**, per the IROH_P2P.md Phase
3 decision: if the relay lived on the Directus host, a Directus outage would also take down peer discovery, at exactly
the moment the community nodes are supposed to take over. Start on n0's public relays; self-host two or more later.

## Where community nodes fit

| Participant                    | Operated by           | Speaks                  | Holds                                 | Survives primary outage               |
| ------------------------------ | --------------------- | ----------------------- | ------------------------------------- | ------------------------------------- |
| **Primary Directus** (+ infra) | project owner         | bus + p2p               | everything (SQL)                      | —                                     |
| **Community node** (Tauri)     | a trusted member org  | p2p only, never the bus | the replicable tiers — see Decision 1 | **yes, serves reads**                 |
| **iroh relay**                 | independent host / n0 | relay protocol          | nothing                               | yes, by being separate                |
| **Browsers / web apps**        | end users             | REST / WS (no iroh)     | nothing                               | only via a read path — see Decision 3 |

The hard line from IROH_P2P.md holds: **a community node never joins the bus.** The bus carries logs, collab field
values, full schema and cache invalidation regardless of permissions. Community nodes are operated by third parties, so
they get the p2p data layer only.

Community nodes also answer an existing open question. IROH_P2P.md asks how the client tier scales, since a full mesh is
O(n²), and lists "a few always-on superpeers" as an option. **Community nodes are those superpeers.** Topology is hub
and spoke: every node keeps a connection to the primary and to a bounded set of other nodes, not to all of them.

## Decisions to make

### 1. Trust — what a community node is allowed to hold

The existing rule: permissions are enforced in the API layer, not the database, so **a full SQL replica on a third-party
machine bypasses every permission.** Even a trusted organization should not end up holding other users' private data on
an office desktop.

- **A — Replicable tiers only (recommended).** A node holds Tier 2 (data already public-read at the Directus level),
  plus optionally a Tier 3 slice scoped to its own organization. It is a cache of what its operator could legitimately
  read anyway. Private data (sessions, user records, member-only content from other orgs) stays server-only.
- **B — Full replica for vetted operators.** Simpler to build, since it is just DB replication, but it turns every
  office desktop into a store of the whole database. It needs encryption at rest, governance and data agreements, and it
  makes a stolen laptop a breach. Not recommended.

### 2. What runs inside the Tauri app

- **A — Rust-native node (recommended).** The Rust side of Tauri runs `iroh` directly and implements the
  `directus/p2p/0` protocol, a local SQLite replica and a small read API. Benefits: the Rust crates include
  **iroh-gossip and iroh-blobs**, which the Node bindings lack (see IROH_P2P.md → Verified against the shipped
  bindings), there is no Node runtime to ship, and no schema migrations run on office machines. Cost: the read API is
  reimplemented rather than reused.
- **B — Directus sidecar.** Bundle Node plus this fork, run against SQLite and reuse the existing Node iroh code. Full
  REST API for free, but a 200 MB+ install, Directus migrations on every desktop, and it pulls the node toward holding
  the whole schema and database (Decision 1B).

With either option, the protocol has to be specified once and implemented in two languages: TypeScript here, Rust in the
node. The spec should live in this repo, next to P2P_TRUST_LAYER.md, and a Rust crate implementing it (e.g.
`crates/directus-p2p`) could live here as well so that one repo owns the protocol.

### 3. Who reads from a node when the primary is down

Browsers cannot speak iroh (no wasm build), and a web app hosted on Cloudflare Workers cannot either. "Data can still be
read from the Tauri nodes" needs an explicit read path:

- **Node-local HTTP.** Each node serves a read-only HTTP API and web UI on its office LAN. Simple, and it covers "our
  office keeps working"; it does not help anyone outside that office.
- **Public exposure per node.** Each node publishes an HTTPS endpoint (e.g. through a tunnel), and web apps fail over to
  a list of healthy nodes. Maximum reach, but it means running a public server on an office desktop, with tunnel
  credentials, abuse surface and uptime tracking.
- **Failover gateway.** A small always-on service, hosted apart from the primary, that dials the mesh over iroh and
  exposes read-only HTTP. Web apps fail over to it. It is one more thing to host, but it keeps office machines off the
  public internet.

This is the decision that determines whether the vision's headline promise is met, so settle it before building
replication.

### 4. Replication format

The primary exports signed datasets over `directus/p2p/0`: a snapshot plus an append-only log of changes, each batch
signed by the root key, so a node verifies what it stores and serves without trusting the peer it got it from. This is
the "tier-2 dataset format" open question in IROH_P2P.md; community nodes make it the first thing to build rather than a
stretch goal. Files and images move peer to peer with iroh-blobs on the Rust side (IROH_P2P.md Phase 5, option c).

### 5. Writes during an outage

**v1 is read-only.** When the primary is down, the network serves stale-but-signed data, and writes wait for the primary
to return. Offline writes can come later through the capability mechanism in P2P_TRUST_LAYER.md, with the node acting as
a verifier that accepts only writes carrying a valid capability.

### 6. Enrollment and revocation

- The node generates its own keypair on first run (OS secure storage, per AUTH_NATIVE.md).
- An organization admin pairs it with a code or ticket; the primary records it and issues a **node capability**: a
  certificate for the role "community node", scoped to what it may replicate (Decision 1), with a TTL.
- The registry is a table of nodes (owner org, `EndpointId`, label, last seen, status), which merges naturally with the
  `directus_user_devices` registry already planned in AUTH_NATIVE.md.
- Revocation is by letting the capability expire and not reissuing it, as with device capabilities.

### 7. Desktops are not servers

Machines sleep, reboot for updates and get switched off on weekends. Availability during an outage is only as good as
the number of nodes that happen to be online, so the primary remains the source of truth, and nodes should report uptime
so the network can see its real resilience. The Tauri app needs autostart, a tray icon, and to stay out of the way. It
must never block the machine's normal use.

## What this changes in the existing plan

- **IROH_P2P.md tier 2** described Tauri desktop apps as per-user clients. The desktop app is now a community node
  operated by an organization. Per-user native clients (desktop or mobile) are not currently planned; end users stay on
  the web.
- **P2P_TRUST_LAYER.md** still applies unchanged as the verification mechanism. Its verifiers are now community nodes
  rather than user devices.
- **The bus work (IROH_BUS_WIRING.md) is unaffected.** It covers infra nodes only. Step 6 is still required before any
  multi-node infra deployment.

## Suggested order of work

1. Finish the bus (IROH_BUS_WIRING.md step 6). It is independent, but it's the foundation that is already half-built.
2. Decide 1, 2 and 3 above.
3. Specify `directus/p2p/0`: handshake, node capability, snapshot plus log messages, signing.
4. Primary side: an env-gated p2p endpoint in this fork that exports the replicable tiers as signed datasets.
5. Node side (Rust): enroll, replicate, verify, store. No serving yet, and check that its data matches the primary's.
6. Node side: the read path chosen in Decision 3.
7. Failover in the consuming web apps.
8. Later: files via iroh-blobs, org-scoped Tier 3 slices, capability-gated offline writes.

## Open questions

- How many hops from the primary may a dataset travel? Can node B replicate from node A while the primary is down, or
  only from the primary? (The signatures make relaying safe; it's a question of freshness and bandwidth.)
- How do web apps discover which nodes, or which gateway, are healthy during an outage when the primary that would
  normally tell them is down? A signed, cached node list is one answer.
- ~~Schema changes: how does a node learn about a new collection or field it should replicate?~~ Answered by
  [LOCAL_FIRST_SCHEMA.md](./LOCAL_FIRST_SCHEMA.md): fields opt in with `directus_fields.sync`, and the signed manifest
  carries the projected schema. Nodes ignore fields they don't know.
- Update channel for the Tauri app (the Tauri updater), and version skew between node and primary protocol versions.
