# Implementation Plan & Task Breakdown — Google Login (Client & Vendor)

[Google OAuth hub](README.md) · [Architecture & Security](architecture-and-security.md) · [Database design](database-design.md) · [API & Frontend spec](api-and-frontend-spec.md)

**Status:** In progress — Phases 0–4 (Client Google OAuth + shared backend foundation, Prisma schema/indexes, CORS/cookies, Swagger, and current docs/diagrams) implemented on **2026-12-02**; Phase 5 (Vendor Seller Center endpoints, `isSellerAuthenticated`, and `/onboarding` UI) and automated test/live verification remain. **Created:** 2026-11-30.

---

## 1. Delivery Phases Overview

The work is structured into **6 sequential, independently testable phases** so each layer can be verified cleanly before wiring the next.

| Phase | Goal | Primary Scope | Exit Gate |
| --- | --- | --- | --- |
| **Phase 0** | Environment & OAuth Credentials | Google Cloud Console + `.env.example` + deps | `google-auth-library` installed; local OAuth Client ID/Secret ready |
| **Phase 1** | Data Model & Shared Middleware | `prisma/schema.prisma`, `packages/middleware/` | Prisma client generated; `isAuthenticated` & `isSellerAuthenticated` unit tests pass |
| **Phase 2** | Gateway CORS & Cookie/JWT Config | `apps/api-gateway`, `apps/auth-service` cookie/CORS helpers | `:3000` & `:3001` CORS allowed; environment-aware cookies & isolated portal cookie helpers tested |
| **Phase 3** | Auth Service Google OAuth + Seller Auth | `apps/auth-service/src/` | PKCE initiation, callback verification, account linking, seller login/refresh/onboarding endpoints unit-tested |
| **Phase 4** | Client Storefront Integration | `apps/client/src/` | Live `GoogleButton` on `/login` & `/sign-up`, `?auth_error` handling, live Client E2E sign-in verified |
| **Phase 5** | Vendor Seller Center & Onboarding | `apps/vendor/src/` | Seller endpoints wired, live `GoogleButton` on `/login`, `/onboarding` flow verified side-by-side with Client |
| **Phase 6** | Swagger, Docs & Security Hardening | Swagger JSON, permanent tests, docs sync | `npm run auth-docs` updated; full test matrix & security checklist verified |

---

## 2. Detailed Task Breakdown (`GO-01` – `GO-24`)

### Phase 0: Dependencies & Configuration Prerequisites

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-01` | Configure Google Cloud OAuth 2.0 Web Client (local dev) | None | Authorized redirect URI `http://localhost:8080/api/auth/google/callback` registered; test users added per [google-cloud-setup.md](google-cloud-setup.md). |
| `GO-02` | Install `google-auth-library` in root `package.json` | None | `google-auth-library` added to workspace dependencies (and `apps/auth-service/package.json` if app-scoped deps are tracked). |
| `GO-03` | Update `.env.example` and config docs with OAuth & portal URLs | None | Documents `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_CALLBACK_URL`, `CLIENT_APP_URL`, `VENDOR_APP_URL`, `CORS_ALLOWED_ORIGINS`, `COOKIE_SECURE`, `COOKIE_SAME_SITE`. |

### Phase 1: Database Schema & Shared Middleware

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-04` | Extend `prisma/schema.prisma` (`sellers`, `oauth_accounts`, `emailVerified`, `avatarUrl`, enums) | None | Schema matches [database-design.md](database-design.md); no `@unique` on nullable `oauth_accounts` FKs; `npx prisma generate` succeeds. |
| `GO-05` | Push schema/indexes to local MongoDB (`npx prisma db push`) | `GO-04` | `users.email`, `sellers.email`, and `oauth_accounts.(provider, providerAccountId, portal)` unique indexes confirmed in MongoDB. |
| `GO-06` | Enforce `role === 'user'` in `packages/middleware/isAuthenticated.ts` | `GO-04` | Seller tokens rejected (`401`/`403`) on customer routes; existing middleware spec tests updated and passing. |
| `GO-07` | Add `packages/middleware/isSellerAuthenticated.ts` and export from `packages/middleware/index.ts` | `GO-04` | Reads `seller_access_token` (or Bearer), verifies `role === 'seller'`, loads `prisma.sellers`, attaches `req.seller`; unit tests cover missing/expired/wrong-role/deleted-seller. |

### Phase 2: Gateway Multi-Origin CORS & Auth Cookie Infrastructure

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-08` | Replace hardcoded CORS origin in `apps/api-gateway/src/main.ts` and `apps/auth-service/src/main.ts` | `GO-03` | Reads `CORS_ALLOWED_ORIGINS` (defaults to `http://localhost:3000,http://localhost:3001`); credentials enabled; rejects wildcard `*`. |
| `GO-09` | Upgrade `apps/auth-service/src/utils/cookies/setCookies.ts` | `GO-03` | Supports `setPortalAuthCookies(res, portal, accessToken, refreshToken)`, `clearPortalAuthCookies(res, portal)`, and `setOAuthBindCookie` / `clearOAuthBindCookie`; aligns access `maxAge` (15m) & refresh `maxAge` (7d); reads `COOKIE_SECURE` and `COOKIE_SAME_SITE`. |
| `GO-10` | Verify gateway proxy preserves multiple `Set-Cookie` headers and `302` redirects | `GO-08`, `GO-09` | Proxy forwards `Location` and all `Set-Cookie` headers from `auth-service` without dropping or mutating them. |

### Phase 3: Auth Service Google OAuth + Seller Endpoints

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-11` | Build OAuth state/PKCE Redis module (`apps/auth-service/src/utils/google-oauth.ts`) | `GO-02`, `GO-09` | Implements `generatePkcePair()`, `createOAuthState()`, atomic Lua `consumeOAuthState()`, `validateReturnTo()`, and `verifyGoogleCodeAndIdToken()` with `nonce` + `email_verified === true` enforcement. |
| `GO-12` | Build account resolution & linking helper (`resolveGoogleAccount`) | `GO-04`, `GO-11` | Implements exact flowchart in [database-design.md](database-design.md): `oauth_accounts` lookup -> email auto-link -> new Client active / new Vendor `PENDING_PROFILE` + `P2002` race recovery. |
| `GO-13` | Add OAuth controllers & routes (`GET /api/auth/google`, `GET /api/auth/google/callback`) | `GO-11`, `GO-12` | Sets `Cache-Control: no-store`, clears `oauth_state_bind`, redirects to portal home, `/onboarding`, or `/login?auth_error=<code>`. |
| `GO-14` | Add Seller session & onboarding controllers/routes (`POST /api/seller/login`, `POST /api/seller/refresh-token`, `GET /api/logged-in-seller`, `POST /api/seller/complete-onboarding`, `POST /api/logout`, `POST /api/seller/logout`) | `GO-07`, `GO-09` | Seller endpoints use isolated seller cookies & `sellers` collection; customer `/api/refresh-token` enforces `role === 'user'`; `password-reset.ts` safely handles `user.password === null`. |
| `GO-15` | Write mocked unit & controller tests for Google OAuth and Seller auth | `GO-13`, `GO-14` | Covers PKCE S256, CSRF state/cookie mismatch, replay rejection, `email_verified: false`, open-redirect blocking, auto-linking, dual-portal isolation, and onboarding transition. |

### Phase 4: Client Storefront Integration (`apps/client`)

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-16` | Add `getGoogleAuthUrl` and `getOAuthErrorMessage` helpers in `apps/client/src/api/auth.ts` | `GO-13` | Validates safe relative `returnTo`; maps all documented `auth_error` codes; updates `currentUserSchema` for optional `avatarUrl`. |
| `GO-17` | Enable `GoogleButton` in `apps/client/src/components/common/AuthCard/AuthCard.tsx` and wire `/login` & `/sign-up` | `GO-16` | Removes disabled placeholder; triggers full-page navigation to `/api/auth/google?portal=client`; shows loading state; displays and cleans `?auth_error` alerts cleanly (wrapped in `<Suspense>`). |
| `GO-18` | Add Client unit tests (`apps/client/src/api/auth.test.ts`) | `GO-16` | Verifies `getGoogleAuthUrl` builds valid URLs, strips unsafe `returnTo` (`//evil.com`, `https://evil.com`), and maps all `auth_error` codes. |

### Phase 5: Vendor Seller Center & Onboarding Integration (`apps/vendor`)

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-19` | Point `apps/vendor/src/api/auth.ts`, `schemas/auth.schema.ts`, and `utils/axiosInstance.ts` to seller endpoints | `GO-14` | Uses `/api/seller/login`, `/api/seller/refresh-token`, `/api/logged-in-seller`, `/api/seller/complete-onboarding`, and `getGoogleAuthUrl('vendor')`. |
| `GO-20` | Enable `GoogleButton` in `apps/vendor/src/components/common/AuthCard/AuthCard.tsx` and wire `/login` | `GO-19` | Removes disabled merchant placeholder; triggers Google OAuth for `portal=vendor`; renders & clears `?auth_error` alert banner. |
| `GO-21` | Build Vendor `/onboarding` page (`apps/vendor/src/app/(routes)/onboarding/page.tsx`) and dashboard guard | `GO-19` | Collects `name`, `shopName`, `phone_number`, `country` with RHF + Zod + `@packages/ui`; submits to `/api/seller/complete-onboarding`; redirects `ACTIVE` sellers to `/` and unauthenticated visitors to `/login`. |

### Phase 6: Swagger, Documentation & Verification

| ID | Task | Depends on | Acceptance Criteria |
| --- | --- | --- | --- |
| `GO-22` | Add `#swagger` annotations to all new routes and regenerate `swagger-output.json` (`npm run auth-docs`) | `GO-13`, `GO-14` | `/api-docs` accurately lists OAuth and Seller endpoints. |
| `GO-23` | Execute full test suite & manual dual-portal browser verification | `GO-15`, `GO-18`, `GO-21` | All unit tests pass; live localhost verification confirms simultaneous Client (`:3000`) + Vendor (`:3001`) sessions, auto-linking, cancellation, and onboarding flow. |
| `GO-24` | Promote docs from `docs/future-plans/google-oauth/` into current `docs/reference/api.md`, `docs/development/authentication.md`, and `docs/reference/configuration.md` | `GO-23` | Current docs accurately reflect shipped behavior and recorded verification results. |

---

## 3. File-by-File Change Manifest

### Backend & Shared Packages

| Action | File Path | Summary of Change |
| --- | --- | --- |
| Modify | `package.json` | Add `google-auth-library` dependency |
| Modify | `.env.example` | Document Google OAuth, portal URLs, CORS origins, and cookie env vars |
| Modify | `prisma/schema.prisma` | Add `sellers`, `oauth_accounts`, enums (`AuthProvider`, `AuthPortal`, `SellerOnboardingStatus`), `emailVerified`, `avatarUrl`, `images.sellerId` |
| Modify | `packages/middleware/isAuthenticated.ts` | Enforce `decoded.role === 'user'` |
| Create | `packages/middleware/isSellerAuthenticated.ts` | Verify `seller_access_token`, enforce `role === 'seller'`, attach `req.seller` |
| Modify | `packages/middleware/index.ts` | Export `isSellerAuthenticated` |
| Modify | `apps/api-gateway/src/main.ts` | Env-driven multi-origin CORS (`:3000`, `:3001`) |
| Modify | `apps/auth-service/src/main.ts` | Env-driven multi-origin CORS (`:3000`, `:3001`) |
| Modify | `apps/auth-service/src/utils/cookies/setCookies.ts` | Environment-aware cookie flags + isolated Client/Vendor/OAuth-bind cookie helpers |
| Create | `apps/auth-service/src/utils/google-oauth.ts` | PKCE generation, Redis state create/atomic consume, Google code exchange, OIDC ID token verification, `returnTo` validator |
| Create | `apps/auth-service/src/utils/google-oauth.spec.ts` | Unit tests for PKCE, state replay, `nonce`, `email_verified`, and open-redirect checks |
| Modify | `apps/auth-service/src/utils/password-reset.ts` | Handle `user.password === null` gracefully for Google-only accounts resetting a password |
| Create | `apps/auth-service/src/controller/oauth.controller.ts` | `startGoogleAuth`, `googleAuthCallback`, account linking/provisioning |
| Create | `apps/auth-service/src/controller/oauth.controller.spec.ts` | Controller tests covering happy paths, auto-link, Vendor onboarding redirect, errors, `P2002` races |
| Create | `apps/auth-service/src/controller/seller-auth.controller.ts` | `loginSeller`, `refreshSellerToken`, `getLoggedInSeller`, `completeSellerOnboarding`, `logoutUser`, `logoutSeller` |
| Create | `apps/auth-service/src/controller/seller-auth.controller.spec.ts` | Unit tests for seller auth & onboarding |
| Modify | `apps/auth-service/src/controller/auth.controller.ts` | Enforce `decoded.role === 'user'` in `refreshToken`; set `emailVerified: true` in `userVerification` |
| Modify | `apps/auth-service/src/routes/auth.router.ts` | Register OAuth, seller auth, onboarding, and logout routes with Swagger comments |

### Frontends (`apps/client` & `apps/vendor`)

| Action | File Path | Summary of Change |
| --- | --- | --- |
| Modify | `apps/client/src/components/common/GoogleButton/GoogleButton.tsx` | Default `type="button"` |
| Modify | `apps/client/src/components/common/AuthCard/AuthCard.tsx` | Enable Google button, accept `onGoogleSignIn` / `googleLoading` / `googleError` props |
| Modify | `apps/client/src/api/auth.ts` | Add `getGoogleAuthUrl` and `getOAuthErrorMessage` |
| Modify | `apps/client/src/schemas/auth.schema.ts` | Optional `avatarUrl` on `currentUserSchema` |
| Modify | `apps/client/src/app/(routes)/login/page.tsx` | Wire Google sign-in action + `?auth_error` alert banner |
| Modify | `apps/client/src/app/(routes)/sign-up/page.tsx` | Wire Google sign-in action + `?auth_error` alert banner |
| Modify | `apps/client/src/api/auth.test.ts` | Unit tests for OAuth URL builder & error mapping |
| Modify | `apps/vendor/src/components/common/GoogleButton/GoogleButton.tsx` | Default `type="button"` |
| Modify | `apps/vendor/src/components/common/AuthCard/AuthCard.tsx` | Enable Google button for merchants |
| Modify | `apps/vendor/src/utils/axiosInstance.ts` | Refresh against `/api/seller/refresh-token` |
| Modify | `apps/vendor/src/api/auth.ts` | Wire `/api/seller/login`, `/api/logged-in-seller`, `/api/seller/complete-onboarding`, `getGoogleAuthUrl` |
| Modify | `apps/vendor/src/schemas/auth.schema.ts` | Add `currentSellerSchema` and `sellerOnboardingSchema` |
| Modify | `apps/vendor/src/app/(routes)/login/page.tsx` | Wire Google sign-in + `?auth_error` alert |
| Create | `apps/vendor/src/app/(routes)/onboarding/page.tsx` | Merchant onboarding form (`shopName`, `phone_number`, `country`, `name`) |
| Modify | `apps/vendor/src/app/page.tsx` | Guard/redirect `PENDING_PROFILE` sellers to `/onboarding` |

---

## 4. Verification & Testing Matrix

### Automated Tests

| Layer | Test Cases Required |
| --- | --- |
| **PKCE & State Helper** | `S256` challenge matches SHA-256 base64url of verifier; Redis state stored with 300s TTL; second consume of same `state` returns `null`; invalid `returnTo` (`//evil.com`, `https://evil.com`, `/foo\r\n`) sanitized to `/`. |
| **OAuth Callback Security** | Missing/mismatched `oauth_state_bind` cookie rejected; `nonce` mismatch rejected; `email_verified: false` rejected with `email_unverified`; Google `?error=access_denied` redirects with `oauth_cancelled` and clears bind cookie. |
| **Account Linking & Provisioning** | New Client creates active `users` + `oauth_accounts`; new Vendor creates `PENDING_PROFILE` `sellers` + `oauth_accounts`; existing email in same portal auto-links without overwriting `password`; same Google `sub` works independently on Client and Vendor; `P2002` race resolves cleanly. |
| **Cookie & Middleware Isolation** | `isAuthenticated` rejects `role: 'seller'` JWT; `isSellerAuthenticated` rejects `role: 'user'` JWT; Client refresh rejects seller refresh cookie; Seller refresh rejects client refresh cookie. |
| **Frontend Unit Tests** | `getGoogleAuthUrl` encodes `portal` & safe `returnTo`; unknown `auth_error` never reflects raw query text; `sellerOnboardingSchema` validates phone/country/shopName bounds. |

### Manual End-to-End Verification Scenarios (Localhost)

1. **Client First-Time Google Login**: Click **Continue with Google** on `http://localhost:3000/login` -> authenticate -> lands on `:3000/` signed in; DevTools shows `access_token` & `refresh_token` (`HttpOnly`); `/profile` shows Google user name & email.
2. **Client Auto-Link Existing Email**: Register `test@gmail.com` via email/OTP -> sign out -> click **Continue with Google** using `test@gmail.com` -> signs into same user ID; password login still works afterward.
3. **Vendor First-Time Google Login + Onboarding**: In the **same browser** (while still signed into Client `:3000`), open `http://localhost:3001/login` -> click **Continue with Google** -> lands on `http://localhost:3001/onboarding` -> fill shop name, phone, country -> lands on `:3001/` Seller Center.
4. **Simultaneous Dual-Portal Check**: Reload `http://localhost:3000/profile` AND `http://localhost:3001/` -> verify BOTH remain independently authenticated (DevTools shows both `access_token`/`refresh_token` AND `seller_access_token`/`seller_refresh_token`).
5. **Cancellation & Error Handling**: Click **Continue with Google** -> click Cancel on Google screen -> returns to `/login` displaying clean alert message, URL cleaned of `?auth_error`.
6. **Callback Replay Defense**: Copy callback URL with `code` + `state` and paste in a second tab -> immediately rejected with `oauth_state_invalid` alert and zero session cookies set.

---

## 5. Rollout & Rollback Notes

- **Feature Flag Safety (Optional):** If deploying before Google OAuth credentials are provisioned in staging/production, check `Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET)` on backend startup (warn in logs, fail closed with `oauth_unavailable` on `/api/auth/google`) and optionally guard frontend button visibility with `NEXT_PUBLIC_GOOGLE_AUTH_ENABLED=true`.
- **Zero-Downtime Schema Rollout:** All new fields on `users` (`emailVerified`, `avatarUrl`) are additive with defaults/nullable types, and `sellers` / `oauth_accounts` are brand-new collections — existing customer login/registration/recovery flows remain 100% backward-compatible.
- **Rollback:** Reverting frontend disables `GoogleButton`; existing password accounts remain unaffected because auto-linking never clears `password`.
