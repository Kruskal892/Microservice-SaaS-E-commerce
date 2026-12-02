# Session and authentication walkthrough

[Documentation hub](../README.md) · [Authentication development](authentication.md) · [API reference](../reference/api.md)

**Status:** Current source implementation. **Updated:** 2026-12-02.

This walkthrough explains how browser sessions work end-to-end across the Next.js client (`apps/client`), the API gateway (`apps/api-gateway`), and the authentication service (`apps/auth-service`).

## 1. Login, Google OAuth, and HttpOnly cookie issuance

Users can start a Client session in two ways:

### Email & password (`/login`)

1. `loginMutation` in [`apps/client/src/api/auth.ts`](../../apps/client/src/api/auth.ts) validates `{ email, password }` with `loginSchema` and posts to `POST /api/login` using [`axiosInstance`](../../apps/client/src/utils/axiosInstance.ts) (`withCredentials: true`).
2. `loginUser` in [`auth.controller.ts`](../../apps/auth-service/src/controller/auth.controller.ts) trims/lowercases the email, verifies the bcrypt password hash, and signs two JWTs containing `{ id: user.id, role: 'user' }`:
   - **`access_token`**: Signed with `JWT_ACCESS_TOKEN_SECRET`, expires in **15 minutes**.
   - **`refresh_token`**: Signed with `JWT_REFRESH_TOKEN_SECRET`, expires in **7 days**.
3. [`setCookies.ts`](../../apps/auth-service/src/utils/cookies/setCookies.ts) writes both tokens as `HttpOnly`, `Path=/` cookies using `COOKIE_SECURE` and `COOKIE_SAME_SITE` (local HTTP: `secure: false, sameSite: 'lax'`; production HTTPS: `secure: true, sameSite: 'lax' | 'none'`) with aligned `maxAge` (15m access, 7d refresh).
4. The HTTP 200 response body returns only `{ message, user: { id, email, name } }`. No tokens are exposed to client JavaScript or stored in `localStorage`.

### Continue with Google (`/login` & `/sign-up`)

1. Clicking **Continue with Google** triggers top-level navigation to `GET <NEXT_PUBLIC_API_URL>/api/auth/google?portal=client`.
2. `startGoogleAuth` persists a 5-minute single-use PKCE/CSRF/nonce record in Redis (`oauth:state:<sha256(state)>`), sets a transient `oauth_state_bind` `HttpOnly` cookie (`SameSite=Lax`, `Path=/api/auth/google/callback`), and redirects to Google.
3. On callback (`GET /api/auth/google/callback`), `googleAuthCallback` clears `oauth_state_bind`, atomically consumes the Redis state, verifies the browser-bind cookie (`timingSafeEqual`), exchanges `code` + `codeVerifier` via `google-auth-library`, validates the Google `id_token` (`iss`, `aud`, `nonce`, `email_verified === true`), links or creates the `users` + `oauth_accounts` record, sets the same `access_token` (15m) and `refresh_token` (7d) cookies, and redirects `302` to `CLIENT_APP_URL` (`/`).
4. See the [Client Google OAuth sequence](../architecture/request-flows.md#google-oauth-20--pkce-client-flow) and [Client UI lifecycle](../architecture/request-flows.md#client-google-sign-in-ui-lifecycle) diagrams.

### Logout (`POST /api/logout`)

`POST /api/logout` clears `access_token` and `refresh_token` using matching cookie attributes and returns `200 { success: true }` with `Cache-Control: no-store`.

## 2. Authenticated requests (`isAuthenticated`)

Protected routes such as `GET /api/logged-in-user` mount [`isAuthenticated`](../../packages/middleware/isAuthenticated.ts):

1. Reads `req.cookies.access_token` first, falling back to `Authorization: Bearer <token>`.
2. Verifies the JWT signature and expiry against `JWT_ACCESS_TOKEN_SECRET` and strictly enforces `decoded.role === 'user'` (rejecting seller tokens).
3. Queries MongoDB (`prisma.users.findUnique`) to confirm the user still exists and attaches `req.user`.
4. Returns `401 Unauthorized` if the token is missing, expired, malformed, wrong-role, or belongs to a deleted user.

## 3. Automatic token refresh (`axiosInstance.ts`)

Because `access_token` JWTs expire after 15 minutes while `refresh_token` lasts 7 days, [`axiosInstance.ts`](../../apps/client/src/utils/axiosInstance.ts) registers a response interceptor to refresh expired access tokens transparently (`POST /api/refresh-token` also enforces `decoded.role === 'user'`):

![Automatic Token Refresh (axiosInstance)](../diagrams/development/01-axios-token-refresh.svg)

### Single-flight deduplication (`refreshPromise`)

If multiple protected requests fail with `401` at the same time, `refreshPromise ??= axiosInstance.post('/api/refresh-token', {}).finally(...)` ensures only one refresh request is sent over the network. All concurrent callers await the same promise and replay their respective `originalRequest` once the new `access_token` cookie is set.

## 4. Current-user cache (`currentUserQuery` and `useUser`)

[`currentUserQuery`](../../apps/client/src/api/auth.ts) and [`useUser`](../../apps/client/src/hooks/useUser.ts) share the signed-in user state across `HeaderActions`, `HeaderBottom` (mobile drawer), and `/profile`:

- **Query key and cache lifetime:** Uses `queryKey: ['user']`, `staleTime: 5 * 60 * 1000` (5 minutes), and `retry: false` (since `axiosInstance` already handles one 401 refresh + retry).
- **Schema validation:** Parses `data.user` through `currentUserSchema` (`{ id, email, name, avatarUrl? }`).
- **Signed-out handling on public pages:** If `GET /api/logged-in-user` still rejects with `401` after the refresh attempt, `currentUserQuery` returns `null` rather than throwing, and `axiosInstance` skips `handleLogout()`. This allows unauthenticated visitors to browse `/` without being forced to `/login`.
- **Post-login hydration:** Password login invalidates `currentUserQuery` before navigating to `/`; Google OAuth performs a full browser redirect to `/`, mounting TanStack Query fresh to hydrate `['user']` from the new cookies.

## 5. Current security boundaries and limitations

- **No refresh token rotation or revocation store:** `POST /api/refresh-token` issues a new `access_token` cookie without rotating `refresh_token` or persisting session state in Redis/MongoDB. `POST /api/logout` clears browser cookies without server-side token blacklisting.
- **Password reset does not revoke active JWTs:** Resetting a password invalidates the single-use recovery grant in Redis, but existing JWT cookies remain valid until their encoded expiry.
- **Cookie policy:** `COOKIE_SECURE` and `COOKIE_SAME_SITE` must be set to `true` + `lax`/`none` over HTTPS in production (local HTTP uses `false` + `lax`).
