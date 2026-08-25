# P2P Trust Layer — Capabilities, Certificates & Crypto

Companion to [IROH_P2P.md](./IROH_P2P.md) and [AUTH_NATIVE.md](./AUTH_NATIVE.md). This doc specifies **how a peer
decides whether to accept a write** when there is no server in the loop — the mechanism that lets the network keep
working (read-only, then read-write) even when the Directus instance is offline.

Scope: the **write-authorization** layer for the public-read / permissioned-write data tier (Tier 2 in IROH*P2P.md).
Private-message end-to-end \_encryption* (Tier 1) is out of scope here — see
[Future work](#future-work-tier-1-encryption).

## The write rule

Everything in this document exists to enforce one rule:

> **A write is accepted by a peer if and only if it is signed by a device key that carries a non-expired capability,
> signed by the Directus root, granting exactly that write.**

Any write that fails any clause — unsigned, wrong signature, expired capability, capability that doesn't chain to the
pinned root, or a capability that doesn't cover this collection/action — is **silently dropped** by every honest peer
and never enters merged state.

This is what "you must be authenticated as an approved user to write" means in a system that has to work while the
authority is offline: **authentication is possession of a valid certificate, not a live session.**

- **"Authenticated"** → the signature proves possession of the device's private key.
- **"Approved user"** → the capability proves Directus vouched for that key and its role.
- **Works offline** → verification runs against data every peer already holds (the pinned root key + replicated role
  definitions); no call home required.
- **Fails safe** → when a capability expires and the CA is unreachable to reissue it, the device loses _write_ access
  and the network degrades to _read-only_ — never to unauthorized-write.

Enforcement of this rule is **opt-in per Directus instance** via `P2P_WRITE_POLICY` (see
[Configuration](#configuration)). A vanilla instance never evaluates it.

## Who the peers are

**Decided:** the peers enforcing everything in this document are **Tauri desktop apps and native mobile apps** — not
browsers, and not the Directus admin SPA. `@number0/iroh` has no wasm build, so a browser tab cannot participate in the
P2P layer at all; and the admin panel is explicitly not required to survive an outage (IROH_P2P.md → Three tiers of
participant).

This is good news for this layer specifically. Every verifier is a native app that can:

- hold a device private key in OS-backed secure storage (Keychain / Credential Manager / Keystore) rather than
  `localStorage`,
- run `@noble/post-quantum` without shipping a multi-megabyte wasm bundle to a browser,
- keep a durable local store of replicated Tier-2 data across restarts,
- maintain long-lived QUIC connections in a background process.

None of those are true in a browser. The platform decision removes most of the hard parts of implementing this spec.

## Directus as Certificate Authority

The Directus instance is the **CA** (certificate authority / capability issuer). It is the one trusted party that
decides who is "approved." Every other node is only a _verifier_.

### Per-device keypairs, not shared role keys

**Each device generates its own keypair.** Directus never distributes a private key, and there is no shared "editor
key."

- ❌ _Shared role key_ — everyone with role `editor` holds the same private key: no per-user attribution, and revoking
  one person means re-keying everyone. Dead end.
- ✅ _Per-device certificate_ — Directus signs a small document binding **this device's public key** to a role and a
  capability set:

```jsonc
// a capability certificate (conceptual)
{
	"device_pub": "<device Ed25519+ML-DSA public key>",
	"user": "<directus_users.id>",
	"role": "editor",
	"caps": [{ "collection": "directory", "actions": ["create", "update"] }],
	"issued": 1753300000,
	"expires": 1753386400, // ~24h later
	"issuer": "<directus root key id>",
	"sig": "<root signature over the above>",
}
```

The write itself is signed by the **device** key and carries (or references) this cert. The cert is signed by the
**root** key. That two-link chain is the whole trust model.

### The two pinned things every app holds

To verify a write completely offline, every app/peer holds two pieces of Directus-published, signed data:

1. **The Directus root public key** — the trust anchor, baked into / pinned by every app. "Is this cert legitimate?"
   reduces to "is it signed by the root I already have?"
2. **The signed role → capability definitions** — what each role is _allowed_ to do, signed by the root and replicated
   over iroh. This lets peers evaluate a capability without asking Directus what `editor` means.

Verification of an incoming write is then purely local:

1. `ed25519_sig` **and** `mldsa65_sig` over the payload match `device_pub`.
2. The cert's `sig` chains to the pinned root public key.
3. The cert is within `[issued, expires]`.
4. The cert's `caps` (cross-checked against the signed role definitions) cover this collection + action.

No network. No live session. That is the property that makes the app survive the CA going down.

## Short-lived certificates & revocation

There is a fundamental asymmetry to design around:

> **Issuance works offline; revocation does not.** A valid certificate chains to the root forever. But "we fired this
> editor" / "we changed the editor role" is a _negative_ fact, and you cannot reliably push a negative fact through a
> network whose authority might be the very thing that's offline.

The answer, used by essentially every serious system, is **short-lived certificates**:

- Capabilities carry a short TTL — **default 24h** (`P2P_CERT_TTL`).
- While Directus is reachable, apps silently re-fetch a fresh cert (on login, on refresh, on a timer). This is a natural
  extension of the token-refresh the API already does.
- If Directus goes down, every device's write-cap **expires within the TTL window**, and the network gracefully degrades
  to **read-only** — the safe direction. Reads keep working from peers indefinitely; writes pause until the CA returns.
- For "revoke _now_, within the window," add an **optional replicated revocation set** (a signed list of revoked cert
  ids / device keys, best-effort). Note there is no gossip primitive in the iroh Node bindings (IROH_P2P.md → Verified
  against the shipped bindings), so this propagates over ordinary peer connections — push on connect, plus a
  push-to-connected-peers on change. The short TTL is the real backstop; the revocation set is opportunistic
  acceleration.

This is a feature, not a limitation: **the system self-heals toward safety** if the CA stays down. Design for
short-lived certs from day one — do not build long-lived certs and try to bolt revocation on later.

## Quantum-resistant crypto

Certificates and root-CA signatures use a **hybrid signature scheme: Ed25519 + ML-DSA-65** (CRYSTALS-Dilithium, NIST
**FIPS 204**), via [`@noble/post-quantum`](https://github.com/paulmillr/noble-post-quantum) (pure TS, works in Node and
the browser; also provides ML-KEM and SLH-DSA).

**Hybrid = both signatures must verify.** A payload carries an `ed25519_sig` (64 bytes, battle-tested classical) and an
`mldsa65_sig` (~3.3 KB, post-quantum). A verifier accepts only if **both** pass — so forgery requires breaking classical
_and_ post-quantum crypto.

Why hybrid rather than pure post-quantum:

- It's the mainstream conservative path — the same move TLS is making with X25519+ML-KEM.
- It hedges implementation bugs in still-young PQ libraries: a flaw in the ML-DSA code alone can't forge a signature,
  because Ed25519 still has to hold.

The same hybrid scheme protects the **long-lived root CA key** — the crown jewel whose signatures anchor every cert, and
therefore the thing that most needs post-quantum strength.

### The signature-size note (no longer a hard limit)

ML-DSA-65 signatures are ~**3.3 KB** and public keys ~**2 KB**.

> **Update 2026-08-25:** this was previously a hard blocker, because iroh-gossip caps messages at 4 KiB. The shipped
> Node bindings have **no gossip** (IROH_P2P.md → Verified against the shipped bindings) and we now use direct QUIC
> streams, which have no message-size ceiling. **The blob-hash indirection workaround is no longer required.**

It remains an _efficiency_ concern rather than a correctness one: 3.3 KB per write is real bandwidth at volume. Still
prefer exchanging a device's certificate **once per session** and having ongoing writes reference the already-known
cert, carrying only the signature over the specific payload. But this is now an optimization we can defer, not a
constraint that shapes the protocol.

## Token / certificate format

Three viable options for the cert container:

| Option                                    | Pros                                                                                                             | Cons                                                               |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| **Custom COSE/CBOR cert** _(recommended)_ | Compact binary; COSE has registered algorithm IDs incl. ML-DSA; full control over the chain-to-root + caps shape | We define the schema and verification code                         |
| **UCAN**                                  | Purpose-built decentralized capabilities; offline-verifiable; chains to a root DID; attenuable/delegable         | JWT/DID-centric; PQ algorithms are not first-class yet; heavier    |
| **Biscuit**                               | Offline-verifiable, attenuable, Datalog policy language for rules; revoke-by-id built in                         | Defaults to Ed25519 (v3); adding a hybrid PQ scheme is non-trivial |

**Recommendation: a custom COSE/CBOR certificate.** The trust model is simple and fixed (single-issuer chain-to-root, no
multi-hop delegation needed for v1), COSE already has algorithm identifiers for ML-DSA, and CBOR keeps the ~3.3 KB PQ
signatures as small as they can be. Revisit UCAN if/when cross-instance delegation (one CA vouching for another) becomes
a requirement.

## CRDT / merge and the apply-gate

Two orthogonal problems, routinely conflated:

- **CRDTs (Automerge / Yjs) solve _merge_** — reconciling concurrent offline edits without conflict.
- **Capabilities solve _authorization_** — deciding who was allowed to make an edit at all.

They compose in exactly one place: the **apply function**.

> The capability check runs **inside** the CRDT / multi-writer apply step. An entry is only merged into shared state if
> its signature + capability verify (the write rule). An unauthorized entry is dropped _before_ it can affect merged
> state — it is never a "valid op we later filter out," it simply never applies.

For a document-shaped public dataset, **Automerge** (via `automerge-repo` with an iroh network adapter) is the natural
fit. For a feed/log-shaped dataset, a signed append-only log with a deterministic apply (Keet's Autobase model, below)
fits better. Either way, authorship is intrinsic because every entry is signed by a device key.

## What we steal from Keet

Keet (Holepunch / Pears — Hypercore + Hyperswarm + Autobase + Hyperbee) is a fully serverless P2P app. Worth stealing:

- **Signed append-only logs (Hypercore).** Every log is owned by a keypair; authorship is intrinsic, not a column you
  can spoof. Model public-directory writes as signed log entries, not mutable rows — it maps directly onto our "every
  write is signed."
- **Autobase as the apply-gate slot.** Autobase deterministically linearizes multiple writers' logs through an apply
  function. That apply function is exactly where our capability check belongs (merge + authorize together).
- **A better root of trust.** Keet's root of trust is _the room creator's device_ — whoever made the room is the
  authority. Our design keeps Keet's resilience but replaces that with **Directus as a proper, usually-online CA**:
  centralized, auditable issuance + decentralized, offline verification. That's better UX than "which random laptop is
  the admin?" — and it's the reason our model has a clean role/permission story that pure P2P apps lack.

## What we steal from Delta Chat

Delta Chat (email transport + Autocrypt/OpenPGP) is the reference for **dumb, commodity, encrypted transport**:

- **The server never sees plaintext.** In Delta Chat the mail server only moves ciphertext; identity is your key. That's
  the model for the (future) Tier-1 private-message case: Directus / iroh relays move encrypted blobs, never plaintext.
- **What we deliberately _don't_ copy: their key trust.** Delta Chat establishes trust peer-to-peer (TOFU + optional QR
  "secure join") because it has no authority. We _have_ an authority — Directus is the CA — so key legitimacy is "signed
  by root," not "I scanned your QR code." Simpler and more manageable for an organization.

## Configuration

The P2P trust layer is **opt-in per instance**. A vanilla Directus deployment sets none of these and behaves exactly as
today.

| Env var                                  | Purpose                                                                                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `P2P_ENABLED`                            | Master switch. Off = vanilla Directus, no P2P behavior.                                                                                   |
| `P2P_WRITE_POLICY=capability`            | Enforce the write rule — "must be an approved user to write."                                                                             |
| `P2P_CA_ROOT_KEY` / `P2P_CA_ROOT_PUBLIC` | This instance's root CA keypair (it _is_ the CA). Private key generated once, stored persistently; public key is the pinned trust anchor. |
| `P2P_CERT_TTL`                           | Capability lifetime. Default `24h`. Drives the safe-degrade window.                                                                       |
| `P2P_CERT_ALGO`                          | Signature scheme id, e.g. `hybrid-ed25519-mldsa65`.                                                                                       |
| `P2P_PUBLIC_COLLECTIONS`                 | Collections replicated as public-read (write-gated by capability).                                                                        |

Reuses the iroh transport vars from IROH_P2P.md (`IROH_NODE_KEY`, `IROH_RELAY_URL`, `IROH_TRUSTED_NODES`). Note that
`IROH_TRUSTED_NODES` is the **infra bus** allowlist and has nothing to do with client-app authorization — client apps
are authorized by capability certificate and never appear in any allowlist.

## Connection to AUTH_NATIVE.md

Native login is the **on-ramp** that mints capabilities:

1. User authenticates to Directus — local password, magic link/code, or **passkey** (see
   [AUTH_NATIVE.md](./AUTH_NATIVE.md)).
2. Directus issues a **short-lived capability certificate** for _this device's_ key, bound to the user's role.
3. The device can now write to the P2P layer until the cert expires; it silently refreshes while online.

The **passkey device key**, the **iroh NodeId**, and the **capability device key** are all the same primitive — "prove
possession of a device-held private key." AUTH_NATIVE.md Phase 5 and IROH_P2P.md Phase 2 both call for converging these
into one `directus_user_devices` table. This trust layer is the reason to do so: registering a passkey, joining the iroh
network, and being issued a write capability become three facets of one device-enrollment ceremony.

## Future work: Tier-1 encryption

Private-message confidentiality (Tier 1 — data that lives only on user devices, server as dumb encrypted relay) is **not
specified here**. When built, the intended approach is a **hybrid KEM: X25519 + ML-KEM-768** (NIST **FIPS 203**, also in
`@noble/post-quantum`) for key exchange — hybrid because "harvest-now-decrypt-later" is a real threat for
confidentiality (unlike signatures, which only need to be unforgeable at verification time). On-device encryption, dumb
ciphertext relay (Delta Chat model), and key distribution/rotation are the open pieces for that phase.
