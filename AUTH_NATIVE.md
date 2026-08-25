# Native Magic Link / Code & Passkey Auth Plan

Adding **passwordless email (magic link + one-time code)** and **passkeys (WebAuthn/FIDO2)** as first-class, built-in
Directus auth methods — not extensions, not external IdPs.

> Companion doc: [IROH_P2P.md](./IROH_P2P.md). Auth is the identity layer the iroh device registry hangs off (see IROH
> Phase 2 — "Registration must prove key possession"). Passkey credentials and iroh `NodeId`s are _both_ per-device
> public-key records; keep the data models parallel so they can converge later.

> **Client platform note (decided 2026-08-25).** Two different clients consume this auth, with different WebAuthn
> stories:
>
> - **The Directus admin SPA (browser)** — standard WebAuthn via `@simplewebauthn/browser`. This is the primary target
>   for Part B and works exactly as specified below.
> - **Tauri desktop / mobile apps** — these are the iroh peers (IROH_P2P.md → Three tiers of participant). Tauri's
>   webview WebAuthn support is inconsistent across platforms; plan on a plugin or native-side implementation there
>   rather than assuming the browser API. Verify per-platform before committing UI to it.
>
> Login on the native clients matters because it is the moment a **capability certificate** gets minted for that
> device's key (P2P_TRUST_LAYER.md → Connection to AUTH_NATIVE.md). Magic-link/code (Part A) is pure HTTP and works
> identically on every client, which makes it the safer first login method for the native apps.

## Why this is a big task

Directus's existing auth model is built around a **single request → single response** shape. Look at `LocalAuthDriver`
(`api/src/auth/drivers/local.ts`): the client POSTs `{ email, password }`, and the driver's `login()` verifies it
synchronously and the `AuthenticationService` mints tokens in the same request.

Both magic link and passkey are **two-round-trip ceremonies**:

1. **Magic link/code**: `POST /request` (issue + email a token) → user clicks/enters → `POST /verify` (redeem token,
   mint session). The two calls are separated by _the user checking their email_ — potentially minutes, different tab,
   different device.
2. **Passkey**: `POST /challenge` (server issues a random challenge) → browser signs it with the authenticator (Touch ID
   / security key / platform passkey) → `POST /verify` (server validates the signature against a stored public key).

Neither fits `AuthDriver.getUserID() → provider.login()` cleanly, because there is no password to verify and the
identity is only established _after_ the second round-trip. So the work is partly **new driver types** and partly **new
router endpoints + storage tables + a token-minting path** that reuses the existing session machinery without going
through the password-shaped `login()` contract.

## How Directus auth works today (the contract we must fit)

Established by reading the code — this is the ground truth to build against.

### The driver interface

`api/src/auth/auth.ts` defines the abstract `AuthDriver`:

```typescript
abstract class AuthDriver {
	abstract getUserID(payload): Promise<string>; // identify the user from request data
	abstract verify(user, password?): Promise<void>; // throw InvalidCredentialsError if bad
	login(user, payload): Promise<void>; // pre-token gate (default no-op)
	refresh(user): Promise<void>; // refresh-time re-check (default no-op)
	logout(user): Promise<void>;
}
```

### Registration & routing

- `registerAuthProviders()` in `auth.ts` reads `AUTH_PROVIDERS` env, and `getProviderInstance(driver, ...)` is a
  **hardcoded switch** mapping driver name → class (`local`, `oauth2`, `openid`, `ldap`, `saml`). **New drivers get
  added to this switch.**
- Each driver exports a `createXAuthRouter(provider)` returning an Express `Router`. `controllers/auth.ts` mounts each
  provider's router at `/auth/login/:provider`, plus the default local router at `/auth/login`.
- `getAuthProvider(name)` retrieves a live instance (used by OAuth/OIDC/SAML callbacks — the pattern we'll reuse for
  stateful ceremonies).

### The token-minting flow

`AuthenticationService.login()` (`api/src/services/authentication.ts`):

1. `provider.getUserID(payload)` → user id
2. fetch user row (incl. `status`, `provider`, `tfa_secret`, `auth_data`)
3. `emitFilter('auth.login', ...)` hook
4. reject unless `user.status === 'active'` **and `user.provider === providerName`** ← important constraint (see below)
5. login-attempts rate limiter (suspends user on repeated failure)
6. `provider.login(user, payload)` ← the driver's gate
7. TFA/OTP check if `tfa_secret` set
8. mint access + refresh tokens (or a session cookie), write `directus_sessions`, emit `auth.login` success

### Constraints this imposes on our design

- **`user.provider` is single-valued per user.** A user row belongs to exactly one provider (step 4). A user created via
  `local` cannot also log in via a `passkey` provider through the standard path — the provider check will reject them.
  **Decision needed** (see Open Questions): treat passkey/magic-link as _additional credentials on any user_ (bypassing
  the provider equality check) vs. dedicated provider rows. Passkeys especially want to be an add-on to an existing
  account, not a separate identity.
- **`auth_data` (JSON column on `directus_users`)** is the existing per-user provider scratch space (used by OAuth for
  refresh tokens). Not suitable for 1-to-many credentials — a user can have several passkeys. Passkeys need their own
  table.
- **The rate limiter keys on `user.id`** and _suspends the account_ after N failures. For magic-link/passkey we must
  rate-limit **before** we know the user (email enumeration, challenge spam) with a separate limiter, and be careful not
  to let an attacker suspend someone else's account by spamming their email.

## Part A — Passwordless Email (Magic Link + Code)

### A.1 Data model

New system collection `directus_login_tokens` (migration in `api/src/database/migrations/`):

| column              | type                 | notes                                                         |
| ------------------- | -------------------- | ------------------------------------------------------------- |
| `id`                | uuid                 | pk                                                            |
| `user`              | m2o → directus_users | nullable until verified? No — resolve at request time         |
| `token_hash`        | string               | **hash** of the secret (argon2/sha256), never store plaintext |
| `type`              | string               | `magic_link` \| `code`                                        |
| `expires`           | timestamp            | short TTL (default 10 min)                                    |
| `used`              | boolean / `used_at`  | single-use enforcement                                        |
| `ip` / `user_agent` | string               | issued-from context, for the confirm screen                   |

- **Magic link** token: long random (nanoid 32+), embedded in a URL.
- **Code**: 6–8 digit numeric, more brute-forceable → shorter TTL, stricter per-user attempt cap, lock after 3–5 tries.
- Store only the **hash**. Compare in constant time. On success, mark used _before_ minting tokens (avoid replay race).

### A.2 Driver + router

New `api/src/auth/drivers/passwordless.ts` → `PasswordlessAuthDriver extends AuthDriver` +
`createPasswordlessAuthRouter(provider)`.

Endpoints (mounted under `/auth/login/:provider`):

- `POST /auth/login/:provider/request` — body `{ email, mode }`.
  - Resolve user by email. **Always return 200** regardless of whether the email exists (prevent enumeration). Only
    actually issue+email if the user exists and is active.
  - Generate token, store hash, send email via existing `api/src/mailer.ts` + a new email template
    (`api/src/mailer/templates/`, alongside the password-reset template which is the closest existing analog to copy).
  - Rate-limit per email + per IP (new limiter, **not** the account-suspending login limiter).
- `POST /auth/login/:provider/verify` — body `{ token }` or `{ email, code, mode }`.
  - Look up by hash, check `expires`/`used`, mark used, then mint tokens.
  - **Minting path**: rather than shoe-horning into `provider.login()`, call `AuthenticationService` with a driver whose
    `getUserID` returns the resolved id and whose `verify`/`login` are no-ops _because the token already proved
    possession_. Cleanest: a small internal method or a `verify()` that trusts a pre-validated flag. Mirror how OAuth
    callbacks resolve a user and then complete login.

The `AuthenticationMode` (`cookie` | `json` | `session`) handling, cookie constants (`REFRESH_COOKIE_OPTIONS`,
`SESSION_COOKIE_OPTIONS`), and `respond` middleware are copy-paste from `local.ts`.

### A.3 Registration / sign-up

Magic link is often _also_ the sign-up path. Decide (Open Questions): does an unknown email auto-provision a user (needs
a default role, like the OAuth `AUTH_x_DEFAULT_ROLE_ID` + `AUTH_x_ALLOW_PUBLIC_REGISTRATION` pattern), or is it
login-only for pre-invited users? Reuse the existing user-invite flow (`UsersService.inviteUser`) semantics for
consistency.

### A.4 Security checklist

- Enumeration-safe request endpoint (constant 200, constant timing — reuse `stall()`).
- Single-use + short TTL + hash-at-rest.
- Separate rate limiter that does **not** suspend accounts.
- Magic-link URL bound to the SPA (`PUBLIC_URL`), token in fragment or one-time exchange to avoid referrer/log leakage.
- Optional device-binding: show the requesting IP/UA on the confirm screen; warn on cross-device redemption.

## Part B — Passkeys (WebAuthn / FIDO2)

### B.1 Library

Use **`@simplewebauthn/server`** (server) + **`@simplewebauthn/browser`** (app). It's the de-facto standard, handles
attestation/assertion parsing, and is maintained. Add to `api/package.json` and `app/package.json`. (Rolling our own
COSE/CBOR/attestation parsing is out of scope and a footgun.)

### B.2 Data model

New system collection `directus_passkeys` — **parallel to the iroh `directus_user_devices` table** in IROH_P2P.md;
consider a shared `directus_user_devices` table with a `type` discriminator so passkeys and iroh NodeIds live together:

| column                     | type                  | notes                                 |
| -------------------------- | --------------------- | ------------------------------------- |
| `id`                       | uuid                  | pk                                    |
| `user`                     | m2o → directus_users  | owner                                 |
| `credential_id`            | string (base64url)    | unique; looked up during assertion    |
| `public_key`               | text (base64url COSE) | verifies future assertions            |
| `counter`                  | bigint                | signature counter, clone-detection    |
| `transports`               | json                  | `['internal','hybrid','usb',...]`     |
| `device_label`             | string                | user-facing name ("MacBook Touch ID") |
| `backed_up`                | boolean               | synced passkey vs. device-bound       |
| `created_at` / `last_used` | timestamp             |                                       |

Plus **ephemeral challenge storage** (registration & auth challenges, ~5 min TTL): a `directus_webauthn_challenges`
table, or the KV store (`api/src/utils/store.ts`) keyed by session/nonce. Challenge must be single-use and bound to the
ceremony.

### B.3 Four endpoints (two ceremonies)

Registration (user already authenticated — adding a passkey to their account):

- `POST /auth/passkey/register/challenge` — `generateRegistrationOptions()`, persist challenge, return options (incl.
  `excludeCredentials` for already-registered passkeys).
- `POST /auth/passkey/register/verify` — `verifyRegistrationResponse()`, on success insert into `directus_passkeys`.

Authentication (login):

- `POST /auth/login/passkey/challenge` — `generateAuthenticationOptions()`. Supports **usernameless/discoverable** login
  (no email needed — the authenticator picks the credential). Persist challenge.
- `POST /auth/login/passkey/verify` — `verifyAuthenticationResponse()` against the stored `public_key`, check+bump
  `counter`, then mint tokens via the same internal path as A.2.

Config: `rpID` (domain), `rpName`, `origin` — derive from `PUBLIC_URL`. **`rpID` must exactly match the domain** or the
browser rejects — a common deployment footgun worth documenting.

### B.4 Driver shape

`PasskeyAuthDriver extends AuthDriver`. `getUserID` resolves from the verified `credential_id` → `user`.
`verify`/`login` are effectively no-ops because the WebAuthn assertion _is_ the proof. The heavy logic lives in the
router; the driver is the thin adapter into `AuthenticationService`.

### B.5 Passkeys as add-on vs. provider

Strong recommendation: **passkeys are a credential type attachable to ANY user**, independent of `user.provider`. This
is the whole point — a user who signed up with a magic link or Google should be able to add a Touch ID passkey. That
means the `user.provider === providerName` check (step 4 above) must be **relaxed for credential-based methods**.
Options:

- A allow-list of "credential providers" that skip the provider-equality gate, resolving identity purely from the
  credential table.
- Or a dedicated internal login path (`AuthenticationService.loginWithVerifiedCredential(userId, ...)`) that shares
  token-minting/TFA/session code but skips provider matching. **Recommended** — cleaner than special-casing the existing
  `login()`.

## Part C — Cross-cutting integration

### C.1 App (Vue SPA — `app/`)

- Login screen: add "Email me a link", "Enter a code", "Sign in with a passkey" options next to the provider list
  (`getAuthProviders()` already feeds the login UI).
- User settings: "Security" / "Passkeys" section to register/name/revoke passkeys (calls B.3 register endpoints).
- Use `@simplewebauthn/browser` `startRegistration()` / `startAuthentication()`.
- Handle the magic-link landing route (deep link → `/verify`).

### C.2 SDK (`sdk/`, `packages/`)

- New auth composables/methods mirroring the endpoints so headless clients can use passwordless/passkey.
- Passkey requires a browser WebAuthn API — document as browser-only in the SDK.

### C.3 TFA interplay

- A **passkey is inherently multi-factor** (possession + biometric). Decide whether passkey login _satisfies/bypasses_
  the `enforce_tfa` policy check (step 7). Reasonable default: passkey counts as strong auth and skips the separate OTP
  prompt; magic-link/code does **not** and still triggers TFA if enforced.

### C.4 Sessions, refresh, logout

- All three methods should produce standard `directus_sessions` rows and reuse `refresh()`/`logout()` unchanged. Nothing
  new needed downstream once tokens are minted through the shared path.

### C.5 Config / env

- `AUTH_PROVIDERS` gains e.g. `magic`, `passkey` entries with `AUTH_MAGIC_DRIVER=passwordless`, etc., following the
  existing convention.
- New env: token TTLs, code length, passkey `rpID`/`rpName`/`origin` (default from `PUBLIC_URL`), enable/disable public
  sign-up per method.

## Files to add / modify

| File                                               | Change                                                                                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `api/src/auth/drivers/passwordless.ts`             | New — magic link + code driver & router                                                             |
| `api/src/auth/drivers/passkey.ts`                  | New — WebAuthn driver & 4-endpoint router                                                           |
| `api/src/auth/drivers/index.ts`                    | Export new drivers                                                                                  |
| `api/src/auth/auth.ts`                             | Add `passwordless` / `passkey` cases to `getProviderInstance` switch                                |
| `api/src/controllers/auth.ts`                      | Mount passkey register endpoints (auth-required, outside `/login`)                                  |
| `api/src/services/authentication.ts`               | Add `loginWithVerifiedCredential()` shared minting path; relax provider gate for credential methods |
| `api/src/database/migrations/xxxx-login-tokens.ts` | `directus_login_tokens`                                                                             |
| `api/src/database/migrations/xxxx-passkeys.ts`     | `directus_passkeys` (+ challenges / device table)                                                   |
| `api/src/mailer/templates/magic-link.liquid`       | New email template                                                                                  |
| `api/src/rate-limiter.ts` (or new)                 | Non-suspending limiter for request/challenge endpoints                                              |
| `api/package.json`                                 | `@simplewebauthn/server`                                                                            |
| `app/` login + security settings                   | UI for all three methods; `@simplewebauthn/browser`                                                 |
| `sdk/`                                             | New auth methods                                                                                    |

## Phasing (ship incrementally)

1. **Phase 1 — Magic code (email OTP).** Simplest end-to-end: table, driver, request/verify, email template, rate
   limiting, shared minting path. Proves the "two-round-trip → tokens" pattern.
2. **Phase 2 — Magic link.** Same backend, adds the URL + SPA landing route.
3. **Phase 3 — Passkey registration.** Auth-required add-a-passkey flow + settings UI. No login yet — lowest risk,
   builds the credential table.
4. **Phase 4 — Passkey login.** Discoverable-credential login + provider-gate relaxation + TFA interplay.
5. **Phase 5 — Converge device model with iroh.** Merge `directus_passkeys` and the iroh `directus_user_devices`
   registry into one public-key/device table (see IROH_P2P.md Phase 2). Passkey registration and iroh NodeId
   registration become two flavors of the same "prove possession of a device key" ceremony.

## Open Questions

- **One user, many providers?** The single-valued `user.provider` is the central obstacle. Recommend a
  `loginWithVerifiedCredential()` bypass path rather than reworking the provider model — but confirm this doesn't break
  assumptions elsewhere (e.g. `refresh()` re-checks `user.provider`).
- **Auto sign-up on unknown email?** Login-only vs. auto-provision with a default role (mirror
  `AUTH_x_ALLOW_PUBLIC_REGISTRATION`).
- **Challenge storage** — dedicated table vs. KV store (`utils/store.ts`) vs. server-side session. KV is simplest but
  must be distributed-safe in multi-node (ties into the `isDistributedSetup()` work in IROH_P2P.md).
- **Does passkey satisfy `enforce_tfa`?** Recommend yes; magic-link no.
- ~~**Upstream-ability**~~ — **resolved 2026-08-25: this is a hard fork.** Modifying upstream files in place is
  therefore fine, and preferable where it produces a better design. Edit `auth.ts`'s provider switch and
  `AuthenticationService` directly rather than working around them; there is no rebase to protect. The corollary is that
  we own the maintenance of anything we touch, so upstream files we edit should be brought up to the same standard as
  new code rather than patched minimally. </content> </invoke>
