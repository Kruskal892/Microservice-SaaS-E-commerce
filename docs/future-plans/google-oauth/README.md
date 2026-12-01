# Google Login (OAuth 2.0 + PKCE) — Client & Vendor Design Package

[Documentation hub](../../README.md) · [Future plans](../README.md) · [Current authentication](../../development/authentication.md)

**Status:** Partially implemented — Client Google OAuth 2.0 + PKCE, shared Prisma schema (`users`, `sellers`, `oauth_accounts`, `images`), multi-origin CORS, env-aware cookies, and `role === 'user'` enforcement shipped on **2026-12-02** (see [current request flows](../../architecture/request-flows.md#google-oauth-20--pkce-client-flow) and [API reference](../../reference/api.md#google-oauth-20--pkce)). Vendor Seller Center endpoints (`isSellerAuthenticated`, `/api/seller/*`) and `/onboarding` UI remain pending. **Created:** 2026-11-30.

This folder contains the complete architecture, security model, database schema, API contracts, frontend UX specifications, operator setup guide, SVG diagrams, and phased implementation plan to enable **Continue with Google** authentication for both:

- **Client Storefront** (`apps/client`, `http://localhost:3000`) — Customer accounts (`users` collection).
- **Vendor Seller Center** (`apps/vendor`, `http://localhost:3001`) — Merchant accounts (`sellers` collection) with first-time onboarding gating (`/onboarding`).

---

## 1. Document & Diagram Index

| Area | Document / Asset | What it owns |
| --- | --- | --- |
| Architecture & Security | [architecture-and-security.md](architecture-and-security.md) | Dual-portal topology, OAuth 2.0 Authorization Code + PKCE flow, Redis state store, cookie isolation, CORS, and threat model |
| Data Model | [database-design.md](database-design.md) | Prisma/MongoDB schema (`users`, `sellers`, `oauth_accounts`, `images`), MongoDB unique-index rules, and account-linking edge cases |
| API & Frontend Spec | [api-and-frontend-spec.md](api-and-frontend-spec.md) | Gateway/Auth endpoints, JWT & cookie specs, `isSellerAuthenticated`, Client/Vendor UI wiring, error codes, and `/onboarding` |
| Implementation Plan | [implementation-plan.md](implementation-plan.md) | 6-phase delivery plan, file-by-file change manifest, task IDs (`GO-01`–`GO-24`), acceptance criteria, and test matrix |
| Operator Setup Guide | [google-cloud-setup.md](google-cloud-setup.md) | Google Cloud Console setup, OAuth consent screen, redirect URIs, `.env` configuration, and local troubleshooting |
| Diagrams (SVG) | [11-google-oauth-system-architecture.svg](../../diagrams/future-plans/11-google-oauth-system-architecture.svg) | Dual-portal system architecture & trust boundaries |
| | [12-google-oauth-pkce-sequence.svg](../../diagrams/future-plans/12-google-oauth-pkce-sequence.svg) | End-to-end Authorization Code + PKCE sequence diagram |
| | [13-google-oauth-data-model.svg](../../diagrams/future-plans/13-google-oauth-data-model.svg) | Prisma/MongoDB ER model (`users`, `sellers`, `oauth_accounts`, `images`) |
| | [14-google-oauth-account-linking-decision.svg](../../diagrams/future-plans/14-google-oauth-account-linking-decision.svg) | Callback account resolution & Vendor onboarding flowchart |
| | [15-google-oauth-cookie-isolation.svg](../../diagrams/future-plans/15-google-oauth-cookie-isolation.svg) | Client vs. Vendor cookie & middleware isolation model |

---

## 2. Executive Summary of Architectural Decisions (ADRs)

| ADR | Decision | Rationale |
| --- | --- | --- |
| **ADR-001** | **Backend OAuth 2.0 Authorization Code Flow + PKCE (`S256`)** owned by `apps/auth-service` behind `apps/api-gateway`. | Keeps Google `CLIENT_SECRET` strictly server-side, avoids third-party Google JS SDK bloat/CSP complexity in Next.js apps, and integrates cleanly with the repository's existing `HttpOnly` JWT cookie session architecture. |
| **ADR-002** | **Single Google callback endpoint** (`GET /api/auth/google/callback`) multiplexed by Redis-stored `portal` (`client` \| `vendor`). | Requires only one registered Authorized Redirect URI per environment in Google Cloud Console (`<API_GATEWAY_URL>/api/auth/google/callback`) instead of maintaining separate OAuth clients or callback URLs per portal. |
| **ADR-003** | **Separate `users` and `sellers` collections** joined via a dedicated `oauth_accounts` collection scoped by `(provider, providerAccountId, portal)`. | Aligns with existing `auth.helper.ts` (`userType: 'user' \| 'seller'`) and allows one person to hold both a Customer account and a Merchant account using the same Google email without role ambiguity or schema pollution. |
| **ADR-004** | **Isolated portal cookie pairs**: Client uses `access_token` / `refresh_token` (`role: 'user'`); Vendor uses `seller_access_token` / `seller_refresh_token` (`role: 'seller'`). | Browsers scope cookies by hostname (not port). Distinct cookie names allow developers and dual-role users to stay signed in to `localhost:3000` (Client) and `localhost:3001` (Vendor) simultaneously without overwriting sessions or escalating privileges. |
| **ADR-005** | **Strict verified-email auto-linking**: require `email_verified === true` on a cryptographically verified Google `id_token` before linking to an existing account with matching normalized email. | Eliminates pre-account-takeover attacks while preserving frictionless login when a user who registered with email/OTP later signs in with Google on the same portal. |
| **ADR-006** | **Vendor onboarding gate (`PENDING_PROFILE` -> `ACTIVE`)**: new Client Google users activate immediately; new Vendor Google users receive seller session cookies and redirect to `/onboarding` to supply `phone_number`, `country`, and `shopName`. | Satisfies seller registration business requirements (`phone_number`, `country`, merchant identity) without forcing a separate pre-registration step before Google sign-in. |

---

## 3. Baseline Gaps Addressed by This Design

Before implementing Google Login, the following baseline gaps in the current repository were identified and are explicitly resolved in this design:

1. **CORS single-origin lock-in**: Both [`apps/api-gateway/src/main.ts`](../../../apps/api-gateway/src/main.ts) and [`apps/auth-service/src/main.ts`](../../../apps/auth-service/src/main.ts) currently hardcode `origin: ['http://localhost:3000']`, blocking XHR/cookie calls from `apps/vendor` (`http://localhost:3001`).
2. **Missing `sellers` model and seller endpoints**: [`prisma/schema.prisma`](../../../prisma/schema.prisma) currently declares only `users` and `images`, and `apps/vendor` temporarily posts to customer `/api/login` and `/api/logged-in-user`.
3. **Unenforced JWT `role` in shared middleware**: [`packages/middleware/isAuthenticated.ts`](../../../packages/middleware/isAuthenticated.ts) checks truthiness of `decoded.role` without asserting `decoded.role === 'user'` or separating seller authentication.
4. **Hard-coded `Secure: true; SameSite: 'none'` cookies**: [`setCookies.ts`](../../../apps/auth-service/src/utils/cookies/setCookies.ts) sets `secure: true, sameSite: 'none'` unconditionally with a 7-day `maxAge` on both tokens, which needs environment-aware handling (`http://localhost` vs HTTPS production) and accurate `maxAge` alignment.
5. **Disabled `GoogleButton` placeholders**: Both [`apps/client/src/components/common/AuthCard/AuthCard.tsx`](../../../apps/client/src/components/common/AuthCard/AuthCard.tsx) and [`apps/vendor/src/components/common/AuthCard/AuthCard.tsx`](../../../apps/vendor/src/components/common/AuthCard/AuthCard.tsx) render disabled Google buttons awaiting live OAuth wiring.

---

## 4. Out of Scope (Follow-Up Work)

To keep delivery focused and low-risk, the following remain separate future tasks:

- Full email/OTP seller registration flow (`POST /api/seller-registration`, `POST /api/verify-seller-registration`) — note: this design introduces the `sellers` schema and seller session/onboarding endpoints so email/OTP seller sign-up can plug in cleanly afterward.
- Refresh-token rotation and Redis/MongoDB session revocation store (tracked under `A-02` in [implementation-plan.md](../implementation-plan.md)).
- Additional OAuth providers (Apple, GitHub, Microsoft) — the `oauth_accounts` model and `AuthProvider` enum are already designed to support them with zero schema migration later.
- Account settings UI for manually unlinking Google or setting a local password for Google-only accounts (documented as a clean Phase 2 enhancement).
