# Request and authentication flows

[Documentation hub](../README.md) · [API reference](../reference/api.md)

**Status:** Current source execution paths. **Reviewed:** 2026-12-02.
These diagrams document implemented code paths in `apps/api-gateway`,
`apps/auth-service`, `packages/middleware`, and `apps/client`.

The Next.js client (`apps/client`) renders a responsive header with session-aware
account actions, persisted theme switching, `/login`, `/sign-up`,
`/forgot-password`, and `/profile`. Both `/login` and `/sign-up` provide live
**Continue with Google** sign-in (via OAuth 2.0 + PKCE through the API gateway)
alongside local email/password and OTP flows. Its local `/api/hello` text route
is independent of the gateway and is described in the
[API reference](../reference/api.md).

## Gateway request lifecycle

Source: [gateway main.ts](../../apps/api-gateway/src/main.ts).

![Gateway Request Lifecycle](../diagrams/architecture/04-gateway-request-lifecycle.svg)

CORS reads `CORS_ALLOWED_ORIGINS` (defaulting to
`http://localhost:3000,http://localhost:3001` with `credentials: true` and
rejecting `*`); it does not establish identity. The rate limiter is per process
and proxy trust is disabled. The gateway transparently forwards `Cookie`,
`Set-Cookie` (multiple headers), and `302` OAuth redirects between browsers and
`auth-service`. See [configuration](../reference/configuration.md).

## Auth request routing

Source: [auth main.ts](../../apps/auth-service/src/main.ts) and
[router](../../apps/auth-service/src/routes/auth.router.ts).

![Auth Request Routing](../diagrams/architecture/05-auth-request-routing.svg)

Auth mounts registration, verification, login, logout, refresh, current-user
lookup (`isAuthenticated`), Google OAuth initiation and callback
(`GET /api/auth/google`, `GET /api/auth/google/callback`), and three password
recovery routes under `/api`, plus Swagger UI (`/api-docs`) and JSON
(`/docs-json`).

## Registration and OTP delivery

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts),
[helpers](../../apps/auth-service/src/utils/auth.helper.ts), and
[mail client](../../apps/auth-service/src/mail/mail.client.ts).

![Registration and OTP Delivery](../diagrams/architecture/06-registration-otp-delivery.svg)

Invalid input stops before the database lookup. Exceptions from Prisma, Redis,
rendering, or SMTP go through the controller's catch to shared error middleware.
Cooldown uses atomic `SET NX` and counting uses `INCR`; the overall sequence is
not one transaction. Initial delivery and resend share this endpoint and the
two-admission quota.

## Registration verification and account creation

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts),
[helpers](../../apps/auth-service/src/utils/auth.helper.ts), and
[prisma client](../../packages/libs/prisma/index.ts).

![Registration Verification and Account Creation](../diagrams/architecture/07-registration-verification.svg)

Registration validation is reused before account lookup; OTP format is checked
before Redis access. Verified accounts are created with `emailVerified: true`
and a cost-10 bcrypt password hash. Matching OTPs are consumed atomically after
persistence, so hashing/database failures preserve the code until expiry.

## Login and JWT issuance

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts)
and [cookie helper](../../apps/auth-service/src/utils/cookies/setCookies.ts).

![Login and JWT Issuance](../diagrams/architecture/08-login-jwt-issuance.svg)

`loginUser` trims and lowercases the submitted email, rejects missing password
hashes (including Google-only accounts), verifies `bcrypt.compare`, and issues
`access_token` (15m JWT and 15m cookie `maxAge`) and `refresh_token` (7d JWT and
7d cookie `maxAge`) carrying `{ id: user.id, role: 'user' }`. Cookie `secure`
and `sameSite` flags are environment-driven via `COOKIE_SECURE` and
`COOKIE_SAME_SITE` (local HTTP: `false` / `lax`; production HTTPS: `true` /
`lax` or `none`). `POST /api/logout` clears both cookies using matching
attributes. See the [API contract](../reference/api.md#login-and-jwt-cookies).

## Google OAuth 2.0 + PKCE client flow

Sources: [google-oauth.ts](../../apps/auth-service/src/utils/google-oauth.ts),
[oauth.controller.ts](../../apps/auth-service/src/controller/oauth.controller.ts),
and [setCookies.ts](../../apps/auth-service/src/utils/cookies/setCookies.ts).

![Client Google OAuth 2.0 + PKCE Flow](../diagrams/architecture/14-google-oauth-client-flow.svg)

1. **Initiation (`GET /api/auth/google?portal=client&returnTo=/`):** Validates
   `portal` (`client` | `vendor`) and sanitizes relative `returnTo` paths
   (blocking `//`, schemes, backslashes, and control characters). Generates
   256-bit `state`, PKCE `codeVerifier`/`codeChallenge` (`S256`), OIDC `nonce`,
   and `browserBindToken`. Stores the handshake JSON in Redis under
   `oauth:state:<sha256(state)>` (`EX 300 NX`), sets the transient
   `oauth_state_bind` `HttpOnly` cookie (`SameSite=Lax`,
   `Path=/api/auth/google/callback`, 5m TTL), and redirects `302` to Google with
   `prompt=select_account`.
2. **Callback (`GET /api/auth/google/callback`):** Sets `Cache-Control: no-store`
   and immediately clears `oauth_state_bind`. Atomically consumes Redis state
   via Lua `GET` + `DEL` (blocking callback replay), verifies the browser-bind
   cookie via SHA-256 + `crypto.timingSafeEqual` (blocking login CSRF),
   exchanges `code` + `codeVerifier` via `google-auth-library` (8s timeout),
   verifies the Google `id_token` JWKS signature, `iss`, `aud`, `nonce`, and
   `email_verified === true`.
3. **Outcome:** On success, resolves the account, sets portal-isolated `HttpOnly`
   JWT cookies, and redirects `302` to `CLIENT_APP_URL + returnTo`. Any failure
   or cancellation sets no session cookies and redirects `302` to
   `/login?auth_error=<fixed_code>`.

## Google account resolution and linking

Source: [resolveGoogleAccount](../../apps/auth-service/src/controller/oauth.controller.ts).

![Google Account Resolution and Linking Flow](../diagrams/architecture/15-google-account-linking-flow.svg)

Matching starts by immutable Google `sub` (`providerAccountId`) scoped to the
target `portal`, so future Google email changes never orphan an Eshop account.
When no `oauth_accounts` row exists for the portal, a verified Google email
auto-links to an existing account with matching normalized email without
overwriting its bcrypt `password` hash (preserving dual Google + password login).
Brand-new accounts are created with nested `oauthAccounts.create` and recover
from concurrent `P2002` unique constraint races with a single lookup retry.

## Client Google sign-in UI lifecycle

Sources: [auth.ts](../../apps/client/src/api/auth.ts),
[AuthCard.tsx](../../apps/client/src/components/common/AuthCard/AuthCard.tsx),
[login/page.tsx](../../apps/client/src/app/(routes)/login/page.tsx), and
[sign-up/page.tsx](../../apps/client/src/app/(routes)/sign-up/page.tsx).

![Client Google Sign-In UI Lifecycle](../diagrams/architecture/16-client-auth-ui-lifecycle.svg)

Clicking **Continue with Google** sets `googleLoading = true` to prevent double
clicks and performs a top-level browser navigation via
`window.location.assign(getGoogleAuthUrl())` (not an Axios XHR call). After
callback redirect to `/`, TanStack Query mounts fresh and `useUser()` hydrates
`['user']` from `GET /api/logged-in-user` (`HeaderActions`, `HeaderBottom`, and
`/profile`). If redirected back with `?auth_error=<code>`, both `<Suspense>`-wrapped
pages map only known enum codes via `getOAuthErrorMessage` (never rendering raw
query text), show an accessible `role="alert"` banner inside `AuthCard`, and
strip `auth_error` with `router.replace(...)` so refreshing does not replay a
stale error.

## Access-token refresh

Source: [refreshToken](../../apps/auth-service/src/controller/auth.controller.ts).

![Access-Token Refresh](../diagrams/architecture/09-access-token-refresh.svg)

`POST /api/refresh-token` verifies `refresh_token`, strictly requires
`decoded.role === 'user'`, confirms the user still exists in MongoDB, and
issues a new 15-minute `access_token` cookie (`maxAge: 15m`). Axios shares one
refresh Promise across concurrent 401s and retries each request once. Refresh
rotation and persisted revocation remain future work. See the
[end-to-end session walkthrough](../development/session-flow.md).

## Shared middleware invocation

[`isAuthenticated`](../../packages/middleware/isAuthenticated.ts) protects
`GET /api/logged-in-user` and remains reusable for future customer routes.
The current-user controller returns `{ id, email, name, avatarUrl }` with
HTTP 200 and `Cache-Control: no-store`.

![Shared Middleware Invocation](../diagrams/architecture/10-shared-middleware-invocation.svg)

The middleware strictly enforces `decoded.role === 'user'` so merchant/seller
JWTs cannot access customer routes. Its direct 401 JSON contains only `message`;
refresh uses the shared `status`/`message` envelope.

## Password recovery execution paths

Sources: [router](../../apps/auth-service/src/routes/auth.router.ts),
[controller](../../apps/auth-service/src/controller/auth.controller.ts),
[OTP helper](../../apps/auth-service/src/utils/auth.helper.ts), and
[reset authorization](../../apps/auth-service/src/utils/password-reset.ts).

These public endpoints enforce recovery authorization through a purpose-specific
OTP and a five-minute single-use reset grant. Google-only accounts
(`password: null`) can also use password recovery to establish a local password
while retaining Google sign-in.

![Password Recovery Execution Paths](../diagrams/architecture/11-password-recovery-paths.svg)

Recovery and registration codes/attempts have separate keys; request quota,
cooldown, and lock keys remain shared. Existing JWTs are not revoked on reset.
See the [API reference](../reference/api.md#password-recovery) for exact
responses and [recovery limitations](../development/authentication.md#password-recovery).

## Shared error path

Source: [error-middleware.ts](../../packages/error-handler/error-middleware.ts).

![Shared Error Path](../diagrams/architecture/12-shared-error-path.svg)

The parser-status check precedes `AppError` handling. Unmatched routes use
Express's default 404, and gateway quota rejection has its own envelope.
The [API reference](../reference/api.md#shared-error-handler-auth-service)
owns exact response formats.
