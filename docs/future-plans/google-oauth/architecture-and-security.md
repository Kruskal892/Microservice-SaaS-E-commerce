# Architecture & Security Design — Google Login (Client & Vendor)

[Google OAuth hub](README.md) · [Database design](database-design.md) · [API & Frontend spec](api-and-frontend-spec.md)

**Status:** Proposed architecture. **Created:** 2026-11-30.

---

## 1. System Architecture & Trust Boundaries

Google OAuth 2.0 authentication is centralized in `apps/auth-service` behind `apps/api-gateway`. Neither Next.js application (`apps/client` or `apps/vendor`) handles Google `CLIENT_SECRET`, performs OAuth token exchanges, or touches MongoDB/Redis directly.

![Dual-Portal Google OAuth System Architecture](../../diagrams/future-plans/11-google-oauth-system-architecture.svg)

### Component Responsibilities

| Component | Port (Local) | Responsibilities in Google OAuth |
| --- | --- | --- |
| **Client Storefront** (`apps/client`) | `:3000` | Navigates browser to `GET <API_URL>/api/auth/google?portal=client`; reads `?auth_error` on `/login` or `/sign-up`; hydrates session via `GET /api/logged-in-user`. |
| **Vendor Seller Center** (`apps/vendor`) | `:3001` | Navigates browser to `GET <API_URL>/api/auth/google?portal=vendor`; reads `?auth_error` on `/login`; hydrates session via `GET /api/logged-in-seller`; enforces `/onboarding` completion when `onboardingStatus === 'PENDING_PROFILE'`. |
| **API Gateway** (`apps/api-gateway`) | `:8080` | Public entry point for browser redirects and XHR calls; enforces multi-origin CORS (`:3000` and `:3001` via env); rate limits OAuth endpoints; forwards `Cookie` and `Set-Cookie` headers transparently to `auth-service`. |
| **Auth Service** (`apps/auth-service`) | `:6001` | Generates PKCE (`S256`), CSRF `state`, and OIDC `nonce`; stores ephemeral handshake state in Redis; exchanges authorization code with Google; verifies `id_token` signature & claims; links/provisions `users` or `sellers`; sets portal-isolated `HttpOnly` JWT cookies and issues 302 redirect. |
| **Redis** (`packages/libs/redis`) | `:6379` | Stores short-lived, single-use OAuth handshake payload (`oauth:state:<sha256(state)>`, TTL 300s). |
| **MongoDB / Prisma** (`packages/libs/prisma`) | `:27017` | Persists `users`, `sellers`, `oauth_accounts`, and `images`. |
| **Google OAuth / OIDC** | External | Authenticates user, obtains consent (`openid email profile`), issues authorization code, exchanges code for verified `id_token` (signed via Google JWKS). |

---

## 2. End-to-End OAuth 2.0 Authorization Code + PKCE Sequence

![OAuth 2.0 Authorization Code + PKCE Login Flow](../../diagrams/future-plans/12-google-oauth-pkce-sequence.svg)

### Step-by-Step Protocol Breakdown

1. **Initiation (`GET /api/auth/google?portal=client|vendor&returnTo=/optional-path`)**
   - User clicks **Continue with Google** in Client (`:3000`) or Vendor (`:3001`).
   - Browser performs a **top-level navigation** (`window.location.assign(...)`, not XHR/Axios) to the API Gateway URL.
   - `auth-service` validates:
     - `portal` must be strictly `'client'` or `'vendor'` (rejects unknown values with `400`).
     - Optional `returnTo` must pass strict relative-path allowlist validation (starts with `/`, does not start with `//`, contains no protocol/host/backslash/CR/LF; defaults to `'/'`).
   - `auth-service` generates four cryptographic random values using `node:crypto`:
     - `state`: 32 bytes base64url (256-bit entropy).
     - `codeVerifier`: 32 bytes base64url; `codeChallenge = base64url(sha256(codeVerifier))` (`PKCE S256`).
     - `nonce`: 16 bytes base64url (binds `id_token` to this authorization request).
     - `browserBindToken`: 32 bytes base64url (stored hashed in Redis and raw in a short-lived `HttpOnly` cookie `oauth_state_bind`).
   - `auth-service` writes the handshake record to Redis with a **5-minute TTL (300s)**:
     - Key: `oauth:state:<sha256(state)>`
     - Value (JSON): `{ portal, returnTo, codeVerifier, nonce, bindHash: sha256(browserBindToken), createdAt }`
   - `auth-service` sets the transient browser-binding cookie:
     - Name: `oauth_state_bind`
     - Attributes: `httpOnly: true`, `sameSite: 'lax'`, `secure: isHttps`, `maxAge: 300_000`, `path: '/api/auth/google/callback'`
   - `auth-service` responds with `302 Found` to `https://accounts.google.com/o/oauth2/v2/auth` with:
     - `client_id`, `redirect_uri`, `response_type=code`, `scope=openid email profile`
     - `state`, `nonce`, `code_challenge`, `code_challenge_method=S256`
     - `prompt=select_account` (allows users with multiple Google accounts to pick personal vs. business account).

2. **Google Authentication & Callback (`GET /api/auth/google/callback?code=...&state=...`)**
   - Always clear `oauth_state_bind` immediately on callback (`res.clearCookie(...)`).
   - If Google returned `?error=access_denied` (user cancelled consent) or another OAuth error:
     - Safely resolve portal from Redis state if present (consuming state atomically), then `302` to `<portalOrigin>/login?auth_error=oauth_cancelled` (or `oauth_failed`).
   - Validate `state` and `code` presence.
   - **Atomic Single-Use Consume**: Execute `GETDEL oauth:state:<sha256(state)>` (or Lua `GET` + `DEL` for Redis < 6.2 compatibility). If missing/expired, redirect with `auth_error=oauth_state_invalid`.
   - **Browser-Binding Check (Login CSRF Defense)**: Hash incoming `req.cookies.oauth_state_bind` with SHA-256 and compare via `crypto.timingSafeEqual` against `record.bindHash`. On mismatch, abort and redirect with `auth_error=oauth_state_invalid`.

3. **Token Exchange & Cryptographic ID Token Verification**
   - `auth-service` exchanges `code` + `code_verifier` + `client_id` + `client_secret` + `redirect_uri` with `https://oauth2.googleapis.com/token` (using `google-auth-library` `OAuth2Client`, 8-second timeout).
   - Verify the returned `id_token` via `client.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_ID })`:
     - Cryptographic signature verified against Google's rotating JWKS keys.
     - `iss` in `['https://accounts.google.com', 'accounts.google.com']`.
     - `aud === GOOGLE_CLIENT_ID`.
     - `exp` not expired.
     - `payload.nonce === record.nonce` (prevents token injection/replay).
     - `payload.sub` non-empty string.
     - `payload.email` present AND **`payload.email_verified === true`** (hard fail if `false` -> `auth_error=email_unverified`).

4. **Account Resolution, Cookie Issuance & Portal Redirect**
   - Normalize `email = payload.email.trim().toLowerCase()`.
   - Resolve or create account in `users` (`portal === 'client'`) or `sellers` (`portal === 'vendor'`) — see [database-design.md](database-design.md).
   - Mint portal-specific 15-minute access JWT and 7-day refresh JWT.
   - Set portal-isolated `HttpOnly` cookies on the `302` response.
   - Redirect (`302 Found`) with `Cache-Control: no-store`:
     - Client -> `${CLIENT_APP_URL}${safeReturnTo}` (default `http://localhost:3000/`).
     - Vendor (`ACTIVE`) -> `${VENDOR_APP_URL}${safeReturnTo}` (default `http://localhost:3001/`).
     - Vendor (`PENDING_PROFILE`) -> `${VENDOR_APP_URL}/onboarding`.

---

## 3. Dual-Portal Cookie & Middleware Isolation

Because browsers scope cookies by **host** (not port), `http://localhost:3000` (Client) and `http://localhost:3001` (Vendor) both send requests to `http://localhost:8080` (API Gateway) and share the `localhost` cookie jar. If both portals shared the same `access_token` cookie name, signing into Vendor would overwrite the Client session (and vice versa).

![Dual-Portal Cookie and Middleware Isolation Model](../../diagrams/future-plans/15-google-oauth-cookie-isolation.svg)

### Cookie Isolation Contract

| Portal | Access Cookie (15m) | Refresh Cookie (7d) | JWT `role` Claim | Auth Middleware | Collection |
| --- | --- | --- | --- | --- | --- |
| **Client** | `access_token` | `refresh_token` | `'user'` | `isAuthenticated` | `users` |
| **Vendor** | `seller_access_token` | `seller_refresh_token` | `'seller'` | `isSellerAuthenticated` | `sellers` |

### Environment-Aware Cookie Policy (Fixing Local HTTP vs. Production HTTPS)

Currently [`apps/auth-service/src/utils/cookies/setCookies.ts`](../../../apps/auth-service/src/utils/cookies/setCookies.ts) hardcodes `secure: true, sameSite: 'none'` and a 7-day `maxAge` for all cookies. For top-level OAuth redirects (`302` from Google -> API Gateway -> Next.js app) and local development over HTTP:

| Attribute | Local Development (`COOKIE_SECURE=false` / `http://localhost`) | Production (`COOKIE_SECURE=true` / HTTPS) |
| --- | --- | --- |
| `httpOnly` | `true` | `true` |
| `secure` | `false` (browsers reject `Secure` cookies on plain `http://` across some setups; `localhost` works reliably with `Lax`) | `true` |
| `sameSite` | `'lax'` (sent on top-level OAuth redirects and same-site `localhost` port requests!) | `'none'` (if API & portals are cross-site domains) or `'lax'` (recommended if sharing root domain e.g. `api.eshop.com`, `eshop.com`, `seller.eshop.com`) |
| `path` | `'/'` | `'/'` |
| `maxAge` (Access) | `15 * 60 * 1000` (15 min — matches JWT `exp`) | `15 * 60 * 1000` |
| `maxAge` (Refresh) | `7 * 24 * 60 * 60 * 1000` (7 days — matches JWT `exp`) | `7 * 24 * 60 * 60 * 1000` |

> [!IMPORTANT]
> **Why `SameSite=Lax` works for `localhost:3000`, `localhost:3001`, and `localhost:8080`**: Under the browser SameSite specification (RFC 6265bis), ports are ignored when computing "same-site" — `http://localhost:3000`, `http://localhost:3001`, and `http://localhost:8080` are all **same-site** (`localhost`) even though they are cross-origin (CORS still applies). Therefore `SameSite=Lax` cookies set by `:8080` during the OAuth callback are reliably stored and sent on both `axiosInstance` XHR calls (`withCredentials: true`) and top-level navigations on `:3000` and `:3001`!

---

## 4. Redis OAuth State Storage Contract

Extends the existing Redis namespace in [authentication.md](../../development/authentication.md#redis-storage-contract) without colliding with OTP keys:

| Key Pattern | Value Shape (JSON) | TTL | Atomicity & Rules |
| --- | --- | --- | --- |
| `oauth:state:<sha256(state)>` | `{ "portal": "client" \| "vendor", "returnTo": "/", "codeVerifier": "...", "nonce": "...", "bindHash": "...", "createdAt": 1764500000000 }` | `300s` (5 min) | Written with `SET key val EX 300 NX`. Consumed atomically via Lua `GET`+`DEL` so a callback URL can never be replayed. |

- **Redis Unavailability**: Mirroring `checkOtpRestrictions`, if `redis.status !== 'ready'`, initiation fails closed (redirects back to `<portalOrigin>/login?auth_error=oauth_unavailable` rather than falling back to unsigned state).
- **No Raw Tokens in Redis**: Neither Google `access_token`, Google `refresh_token`, nor raw `state` is stored; only the SHA-256 hash of `state` is used as the key, and the PKCE `codeVerifier` is purged immediately upon callback consumption.

---

## 5. Multi-Origin CORS & Gateway Proxy Updates

Both `apps/api-gateway` and `apps/auth-service` must replace hardcoded `origin: ['http://localhost:3000']` with an environment-driven allowlist:

- Env var: `CORS_ALLOWED_ORIGINS=http://localhost:3000,http://localhost:3001`
- Parse into a trimmed array, reject wildcard `'*'` when `credentials: true`.
- **Gateway Proxy Note (`express-http-proxy`)**:
  - Verify `express-http-proxy` forwards `Set-Cookie` arrays (multiple cookies: `access_token`, `refresh_token`, `oauth_state_bind`) intact without collapsing them.
  - Ensure `GET /api/auth/google` and `GET /api/auth/google/callback` work smoothly under the gateway rate limiter (consider a dedicated OAuth route limiter or note that 100 req / 15 min is sufficient for normal flows while preventing abuse).
  - Never cache OAuth initiation or callback responses (`Cache-Control: no-store`, `Pragma: no-cache`).

---

## 6. Threat Model & Security Controls Matrix

| Threat | Attack Vector | Mitigation in This Design |
| --- | --- | --- |
| **Login CSRF** | Attacker starts OAuth flow, tricks victim into opening attacker's callback URL so victim is logged into attacker's account. | Dual defense: single-use Redis `state` (256-bit) **AND** `oauth_state_bind` `HttpOnly` cookie bound via SHA-256 hash comparison (`timingSafeEqual`). |
| **Authorization Code Interception** | Malware or proxy intercepts `code` from redirect URI. | Mandatory **PKCE (`S256`)** — `code_verifier` never leaves Redis/auth-service; Google rejects code exchange without matching verifier. |
| **ID Token Replay / Forgery** | Attacker replays an ID token issued for another app or session. | `google-auth-library` validates JWKS signature, `iss`, `aud === GOOGLE_CLIENT_ID`, `exp`, and exact `nonce` match against Redis state. |
| **Pre-Account Takeover** | Attacker creates an unverified Google account with victim's email to hijack victim's local account. | Hard gate: `payload.email_verified === true` is strictly required before any account lookup, link, or creation. |
| **Open Redirect** | Attacker crafts `?returnTo=https://evil.com` or `//evil.com`. | Strict allowlist validator accepts only single-leading-slash relative paths (`/profile`, `/orders`); origin is always resolved server-side from trusted `CLIENT_APP_URL` / `VENDOR_APP_URL` env vars. |
| **Cross-Portal Session Collision / Privilege Escalation** | Client user uses their `access_token` on a seller endpoint, or Vendor login clobbers Client cookie on `localhost`. | Isolated cookie names (`access_token` vs `seller_access_token`), explicit `role` claim enforcement (`isAuthenticated` requires `role === 'user'`, `isSellerAuthenticated` requires `role === 'seller'`), and separate collection lookups (`users` vs `sellers`). |
| **Callback Replay** | Re-submitting a previously used callback URL. | Atomic Lua `GET` + `DEL` consumes `oauth:state:<hash>` on first attempt; second attempt fails with `oauth_state_invalid`. |
| **Sensitive Data Leakage** | Google secrets, PKCE verifier, tokens, or raw errors leaked in logs or URLs. | Error redirects carry only fixed enum error codes (`?auth_error=oauth_cancelled`); server logs omit `code`, `codeVerifier`, `id_token`, and JWT values. |
