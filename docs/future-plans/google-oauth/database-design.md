# Database & Account Linking Design — Google Login (Client & Vendor)

[Google OAuth hub](README.md) · [Architecture & Security](architecture-and-security.md) · [Current Prisma schema](../../../prisma/schema.prisma)

**Status:** Proposed schema extension (MongoDB + Prisma 6.19). **Created:** 2026-11-30.

---

## 1. Entity-Relationship Model

The data model introduces dedicated `sellers` and `oauth_accounts` collections alongside the existing `users` and `images` collections. Storing federated identities in `oauth_accounts` keeps `users` and `sellers` clean, supports future OAuth providers (Apple, GitHub) with zero schema churn, and allows a single Google identity (`sub`) to link independently to one Client account and one Vendor account.

![Google OAuth Identity Data Model](../../diagrams/future-plans/13-google-oauth-data-model.svg)

---

## 2. Proposed Prisma Schema (`prisma/schema.prisma`)

```prisma
generator client {
  provider = "prisma-client-js"
}

datasource db {
  provider = "mongodb"
  url      = env("DATABASE_URL")
}

enum AuthProvider {
  GOOGLE
}

enum AuthPortal {
  CLIENT
  VENDOR
}

enum SellerOnboardingStatus {
  PENDING_PROFILE
  ACTIVE
}

model images {
  id       String   @id @default(auto()) @map("_id") @db.ObjectId
  file_id  String
  url      String
  userId   String?  @unique @db.ObjectId
  users    users?   @relation(fields: [userId], references: [id])
  sellerId String?  @unique @db.ObjectId
  sellers  sellers? @relation(fields: [sellerId], references: [id])
}

model users {
  id            String           @id @default(auto()) @map("_id") @db.ObjectId
  name          String
  email         String           @unique
  emailVerified Boolean          @default(false)
  password      String?
  avatarUrl     String?
  avatar        images?
  following     String[]
  oauthAccounts oauth_accounts[]
  createdAt     DateTime         @default(now())
  updatedAt     DateTime         @updatedAt
}

model sellers {
  id               String                 @id @default(auto()) @map("_id") @db.ObjectId
  name             String
  email            String                 @unique
  emailVerified    Boolean                @default(false)
  password         String?
  phone_number     String?
  country          String?
  shopName         String?
  onboardingStatus SellerOnboardingStatus @default(PENDING_PROFILE)
  avatarUrl        String?
  avatar           images?
  oauthAccounts    oauth_accounts[]
  createdAt        DateTime               @default(now())
  updatedAt        DateTime               @updatedAt
}

model oauth_accounts {
  id                String       @id @default(auto()) @map("_id") @db.ObjectId
  provider          AuthProvider
  providerAccountId String
  portal            AuthPortal
  providerEmail     String
  userId            String?      @db.ObjectId
  user              users?       @relation(fields: [userId], references: [id], onDelete: Cascade)
  sellerId          String?      @db.ObjectId
  seller            sellers?     @relation(fields: [sellerId], references: [id], onDelete: Cascade)
  createdAt         DateTime     @default(now())
  updatedAt         DateTime     @updatedAt

  @@unique([provider, providerAccountId, portal])
  @@index([userId])
  @@index([sellerId])
}
```

---

## 3. Critical MongoDB + Prisma Index Rules

> [!WARNING]
> **Avoid `@unique` on nullable foreign keys in `oauth_accounts` on MongoDB.**
> In MongoDB, a standard unique index treats `null` as a value. Putting `@unique` on nullable `userId` or `sellerId` in `oauth_accounts` causes MongoDB to throw `E11000 duplicate key error` as soon as a second Vendor row has `userId: null` (or a second Client row has `sellerId: null`).

### How This Schema Stays MongoDB-Safe

1. **Primary Identity Uniqueness**: `@@unique([provider, providerAccountId, portal])` uses three **non-null required** fields:
   - Prevents the same Google `sub` from creating two Client `oauth_accounts`.
   - Prevents the same Google `sub` from creating two Vendor `oauth_accounts`.
   - Explicitly **permits** the same Google `sub` to have one `CLIENT` link (pointing to `users`) and one `VENDOR` link (pointing to `sellers`).
2. **Nullable `images.userId` / `images.sellerId` Caveat**:
   - Note that `images` already had `userId String? @unique`. When adding `sellerId String? @unique`, **never store explicit `null`** when creating an `images` row (omit the unused field in Prisma writes — `undefined` rather than `null`) so MongoDB's sparse/missing-field semantics avoid `E11000` collisions, AND store Google profile photos in the lightweight `avatarUrl String?` field on `users`/`sellers` rather than creating external-URL rows inside `images` (which is reserved for uploaded media with `file_id`).
3. **Invariant Check in Service Code**:
   - When `portal === 'CLIENT'`: `userId` MUST be set and `sellerId` MUST be omitted (`undefined`).
   - When `portal === 'VENDOR'`: `sellerId` MUST be set and `userId` MUST be omitted (`undefined`).
4. **Index Synchronization**:
   - After modifying `prisma/schema.prisma`, run `npx prisma generate` and `npx prisma db push` against the target MongoDB instance to create the `sellers` collection, `oauth_accounts` collection, and unique indexes (`users.email`, `sellers.email`, `oauth_accounts.(provider, providerAccountId, portal)`).

---

## 4. Account Resolution & Linking Algorithm

When `auth-service` receives a verified Google ID token (`{ sub, email, email_verified, name, picture }`) for `portal` (`CLIENT` or `VENDOR`):

```text
1. Require email_verified === true (else abort -> auth_error=email_unverified).
2. Normalize email = email.trim().toLowerCase().
3. Normalize displayName = (name?.trim() || email.split('@')[0]).slice(0, 100).
4. Query oauth_accounts by unique compound key:
      { provider: 'GOOGLE', providerAccountId: sub, portal }
5. IF oauth_account found:
      - Load linked user (if CLIENT) or seller (if VENDOR).
      - Update oauth_account.providerEmail if Google primary email changed.
      - Backfill avatarUrl only if currently empty (do not overwrite custom uploaded avatar).
      - Return account.
6. ELSE (no existing Google link for this portal):
      - Query portal collection (`users` or `sellers`) by normalized `email`.
      - IF existing account found (Auto-Link):
          - Insert `oauth_accounts` row linking `(GOOGLE, sub, portal)` to existing `account.id`.
          - Set `emailVerified: true` if it was `false`, backfill `avatarUrl` if empty.
          - Return account.
      - ELSE (New Account Provisioning):
          - IF portal === 'CLIENT':
              Create `users` row (`name`, `email`, `emailVerified: true`, `password: null`, `avatarUrl: picture`, `following: []`) + nested `oauthAccounts.create(...)`.
          - IF portal === 'VENDOR':
              Create `sellers` row (`name`, `email`, `emailVerified: true`, `password: null`, `onboardingStatus: 'PENDING_PROFILE'`, `avatarUrl: picture`) + nested `oauthAccounts.create(...)`.
          - Return newly created account.
```

### Concurrency & Race-Condition Handling (`P2002`)

If a user double-clicks or opens two concurrent Google sign-in tabs for the same portal:
- Prisma may throw `P2002` (unique constraint violation on `email` or `(provider, providerAccountId, portal)`).
- Catch `P2002` once and re-run the lookup by `(provider, providerAccountId, portal)` (or by `email` + link) cleanly instead of failing with a 500 error.

---

## 5. Edge-Case Resolution Matrix

| Scenario | Portal | Expected System Behavior |
| --- | --- | --- |
| **Existing email/OTP user clicks Google** | Client or Vendor | Matches normalized `email` in that portal's collection, creates `oauth_accounts` link, preserves existing `password` hash so **both** password login and Google login continue to work. |
| **Google-only user (`password: null`) tries email/password login** | Client or Vendor | `loginUser` / `loginSeller` checks `if (!account.password)` and returns `401` (`"Invalid email or password"` — or user-friendly `"This account uses Google sign-in. Continue with Google or reset your password."` if UX messaging is preferred over strict enumeration hiding; note existing `loginUser` already returns generic `401 Invalid email or password`). |
| **Google-only user uses Forgot Password** | Client | Existing [`password-reset.ts`](../../../apps/auth-service/src/utils/password-reset.ts) hashes the current password into the Redis grant (`user.password ?? ''` — verify null handling during implementation!). Completing password reset sets a bcrypt password so the user can then sign in via either Google or password. |
| **Existing Client user clicks Google on Vendor** | Vendor | `oauth_accounts` query is scoped to `portal: 'VENDOR'`, and email lookup targets `sellers` (not `users`). Creates a brand-new `sellers` record in `PENDING_PROFILE` state and redirects to `/onboarding`. Client session on `:3000` remains completely untouched. |
| **Vendor with `PENDING_PROFILE` signs in again later** | Vendor | Loads linked `sellers` record, sees `onboardingStatus === 'PENDING_PROFILE'`, issues seller cookies, and redirects to `/onboarding` until required business fields are submitted. |
| **Existing email/OTP user has `emailVerified: false` (legacy row)** | Client | Because existing OTP users verified email at signup, backfill `emailVerified: true` on OTP signup (`userVerification`) and on verified Google auto-link. |
| **Google user changes their Google email later** | Client or Vendor | Step 4 matches by immutable Google `sub` (`providerAccountId`), **not** email, so the user still logs into the exact same Eshop account without losing orders/storefront data. |
| **Unverified Google Workspace / alias email** | Client or Vendor | `payload.email_verified !== true` is rejected immediately before any DB query; redirects to `/login?auth_error=email_unverified`. |
| **Database write fails mid-provisioning** | Client or Vendor | Use Prisma nested `create` (`users.create({ data: { ..., oauthAccounts: { create: ... } } })`) or transaction so orphan `users`/`sellers` without `oauth_accounts` are avoided; on failure redirect to `/login?auth_error=oauth_failed`. |
