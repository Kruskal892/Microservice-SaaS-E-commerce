# Current database design

[Documentation hub](../README.md) · [Source schema](../../prisma/schema.prisma)

**Status:** Active Prisma/MongoDB schema; synced to the development MongoDB
instance via `npx prisma db push` and `npx prisma generate`. **Reviewed:** 2026-12-02.

## Current Prisma schema

The datasource uses MongoDB and `DATABASE_URL`. The generator is
`prisma-client-js`, consumed by the shared wrapper through `@prisma/client`.
The schema declares four collections (`users`, `oauth_accounts`, `sellers`, and
`images`) and three enums (`AuthProvider`, `AuthPortal`, and
`SellerOnboardingStatus`). Catalog, cart, orders, persisted sessions, and
tenancy have no models yet.

The Next.js client (`apps/client`) and Seller Center (`apps/vendor`) have no
direct Prisma access; all identity reads and writes flow through `auth-service`.
See [implementation status](../operations/implementation-status.md).

![Current Prisma Schema](../diagrams/architecture/01-prisma-schema.svg)

| Model | Declared fields & indexes |
| --- | --- |
| `users` | Generated ObjectId; `name`; unique `email`; `emailVerified` (default `false`); optional bcrypt `password` (`null` for Google-only users); optional `avatarUrl`; optional `avatar` (`images`); `following` string array; `oauthAccounts` relation; `createdAt` / `updatedAt` |
| `oauth_accounts` | Generated ObjectId; `provider` (`AuthProvider`: `GOOGLE`); `providerAccountId` (immutable Google `sub`); `portal` (`AuthPortal`: `CLIENT` \| `VENDOR`); `providerEmail`; optional `userId` / `sellerId` foreign keys (`onDelete: Cascade`); compound unique index `(provider, providerAccountId, portal)`; non-unique indexes on `userId` and `sellerId` |
| `sellers` | Generated ObjectId; `name`; unique `email`; `emailVerified` (default `false`); optional `password`; optional `phone_number`, `country`, `shopName`; `onboardingStatus` (`SellerOnboardingStatus`: `PENDING_PROFILE` \| `ACTIVE`, default `PENDING_PROFILE`); optional `avatarUrl` / `avatar`; `oauthAccounts` relation; `createdAt` / `updatedAt` |
| `images` | Generated ObjectId; required `file_id` and `url`; optional unique `userId` and optional unique `sellerId` |

### MongoDB-safe uniqueness rules

- **`oauth_accounts` nullable foreign keys:** `userId` and `sellerId` deliberately
  use `@index` (not `@unique`) because MongoDB treats `null` as an indexed value
  and would reject a second row with `sellerId: null` or `userId: null`.
- **Portal-scoped identity uniqueness:** `@@unique([provider, providerAccountId, portal])`
  uses three required non-null fields so one Google `sub` can link independently
  to at most one Client `users` record and at most one Vendor `sellers` record.
- **Google profile photos:** External Google picture URLs are stored in
  `users.avatarUrl` / `sellers.avatarUrl`, keeping the `images` collection
  reserved for uploaded media with a `file_id`. When creating `oauth_accounts` or
  `images` rows, omit the unused portal foreign key (`undefined`) rather than
  writing explicit `null`.

## Current reads, writes, and transient state

### Email / OTP registration and password login

- **Registration (`POST /api/user-registration`):** Queries
  `users.findUnique({ where: { email } })` using a trimmed, lowercased email to
  reject duplicates. Does not write to MongoDB.
- **Verification (`POST /api/verify-registration`):** Reuses registration
  validation and lowercase email normalization, validates the Redis OTP, hashes
  the password with bcrypt (cost 10), and persists the user with
  `emailVerified: true`:

  ```ts
  await prisma.users.create({
    data: { name, email, password: hashedPassword, emailVerified: true },
  });
  ```

  Matching OTP/attempt keys are consumed atomically after persistence. Concurrent
  duplicate writes map Prisma `P2002` to the existing-user validation error.
- **Login (`POST /api/login`):** Normalizes the submitted email (trim +
  lowercase), queries `users.findUnique({ where: { email: normalizedEmail } })`,
  rejects accounts without a `password` hash (such as Google-only accounts),
  verifies the bcrypt hash, and sets `access_token` / `refresh_token` cookies.
- **Refresh & current user (`POST /api/refresh-token`, `GET /api/logged-in-user`):**
  Verify the JWT and enforce `role === 'user'`, then look up
  `users.findUnique({ where: { id } })`. Neither writes session or revocation
  records. `GET /api/logged-in-user` returns `{ id, email, name, avatarUrl }`.

### Google OAuth account resolution (`oauth.controller.ts`)

After `auth-service` verifies the Google `id_token` (`iss`, `aud`, `nonce`, and
`email_verified === true`), `resolveGoogleAccount` executes against MongoDB:

1. **Existing link lookup:** Queries `oauth_accounts` by compound unique key
   `(GOOGLE, sub, portal)`. If found, updates `providerEmail` when changed and
   backfills `emailVerified: true` / empty `avatarUrl` without overwriting an
   existing avatar.
2. **Verified-email auto-link:** If no link exists, queries `users` (or
   `sellers` for `portal=vendor`) by normalized `email`. When found, inserts an
   `oauth_accounts` row linking `(GOOGLE, sub, portal)` to that account while
   preserving its existing `password` hash so both Google and password sign-in
   work.
3. **New account provisioning:** If no account exists, performs a Prisma nested
   write (`users.create` / `sellers.create` with nested `oauthAccounts.create`),
   setting `emailVerified: true`, `password: null`, and `avatarUrl`. On a
   concurrent `P2002` unique constraint race, retries resolution cleanly once.

### Transient Redis state

OTP values, request counts, attempt tracking, cooldowns, single-use password
reset grants, and single-use Google OAuth PKCE handshakes
(`oauth:state:<sha256(state)>`, 300-second TTL) live in Redis outside MongoDB.
See [authentication development](../development/authentication.md#redis-storage-contract)
for the complete Redis key contract. No transaction spans SMTP, Google OIDC,
Redis, and MongoDB.

## Remaining data constraints

- Treat `users.following` as plain strings; no declared relation enforces it.
- Seller auth endpoints (`POST /api/seller/login`, `GET /api/logged-in-seller`,
  onboarding completion) are not yet mounted even though the `sellers` model and
  indexes are now present in MongoDB.
- No migration or seed files are tracked. After schema updates, run
  `npx prisma db push` and `npx prisma generate` (see
  [database setup](../development/getting-started.md#prisma-and-mongodb)).

The [proposed commerce data model](../future-plans/architecture/commerce-data-model.md)
contains the future catalog/cart/order ERD, consistency policy, and index ideas.
