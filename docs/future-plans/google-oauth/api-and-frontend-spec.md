# API Contract & Frontend UX Specification — Google Login (Client & Vendor)

[Google OAuth hub](README.md) · [Architecture & Security](architecture-and-security.md) · [Current API reference](../../reference/api.md)

**Status:** Proposed contract. **Created:** 2026-11-30.

---

## 1. Callback Account Resolution & Onboarding Decision Flow

![Callback Account Resolution and Vendor Onboarding Gate](../../diagrams/future-plans/14-google-oauth-account-linking-decision.svg)

---

## 2. Backend HTTP Endpoints (`apps/auth-service` via `apps/api-gateway`)

All routes below are mounted under `/api` in `apps/auth-service` and publicly reachable through `apps/api-gateway` (`http://localhost:8080`).

### 2.1 Google OAuth Initiation — `GET /api/auth/google`

Starts the Authorization Code + PKCE flow for the requested portal.

- **Method & Path:** `GET /api/auth/google`
- **Query Parameters:**
  - `portal` (required): `'client'` | `'vendor'`
  - `returnTo` (optional): Safe relative path starting with `/` (not `//`, no scheme/host/backslash/newline). Defaults to `'/'`.
- **Headers:** `Cache-Control: no-store`
- **Responses:**
  - `302 Found`: Sets transient cookie `oauth_state_bind` (`HttpOnly`, `SameSite=Lax`, `Path=/api/auth/google/callback`, `maxAge=300000`) and redirects to `https://accounts.google.com/o/oauth2/v2/auth?...`.
  - `400 Bad Request`: Invalid or missing `portal` parameter (returns JSON `{ "status": "error", "message": "Invalid authentication portal" }`).
  - `302 Found` (Redis/config unavailable when `portal` is valid): Redirects to `<portalOrigin>/login?auth_error=oauth_unavailable`.

### 2.2 Google OAuth Callback — `GET /api/auth/google/callback`

Handles Google's redirect, verifies state/PKCE/nonce/ID token, links or provisions the account, issues isolated JWT cookies, and redirects to the target portal.

- **Method & Path:** `GET /api/auth/google/callback`
- **Query Parameters (from Google):** `code`, `state`, or `error` (`access_denied`, etc.)
- **Incoming Cookie:** `oauth_state_bind` (always cleared on response)
- **Headers:** `Cache-Control: no-store`, `Pragma: no-cache`
- **Success Redirects (`302 Found`):**
  - **Client (`portal === 'client'`):**
    - Sets `access_token` (15m JWT, `role: 'user'`) and `refresh_token` (7d JWT, `role: 'user'`).
    - `Location: ${CLIENT_APP_URL}${returnTo}`
  - **Vendor Active (`portal === 'vendor'` and `onboardingStatus === 'ACTIVE'`):**
    - Sets `seller_access_token` (15m JWT, `role: 'seller'`) and `seller_refresh_token` (7d JWT, `role: 'seller'`).
    - `Location: ${VENDOR_APP_URL}${returnTo}`
  - **Vendor Onboarding Pending (`portal === 'vendor'` and `onboardingStatus === 'PENDING_PROFILE'`):**
    - Sets `seller_access_token` (15m JWT, `role: 'seller'`) and `seller_refresh_token` (7d JWT, `role: 'seller'`).
    - `Location: ${VENDOR_APP_URL}/onboarding`
- **Failure Redirects (`302 Found`, no session cookies set):**
  - `Location: ${portalOrigin}/login?auth_error=<error_code>` (if `portal` cannot be recovered from state, defaults safely to `${CLIENT_APP_URL}/login?auth_error=oauth_state_invalid`).

### 2.3 Dedicated Seller Session & Onboarding Endpoints

Because `apps/vendor` currently calls customer `/api/login`, `/api/refresh-token`, and `/api/logged-in-user`, introducing isolated seller sessions requires matching seller endpoints:

| Method & Path | Middleware | Purpose & Response |
| --- | --- | --- |
| `POST /api/seller/login` | Public | Email + password login against `sellers`; sets `seller_access_token` & `seller_refresh_token` (`role: 'seller'`). Returns `200 { message, seller: { id, email, name, onboardingStatus, shopName, avatarUrl } }`. |
| `POST /api/seller/refresh-token` | Public (`seller_refresh_token` cookie) | Verifies `seller_refresh_token` (`role === 'seller'`), checks `sellers` exists, issues new 15m `seller_access_token`. Returns `201 { message, success: true }`. |
| `GET /api/logged-in-seller` | `isSellerAuthenticated` | Returns `200` (`Cache-Control: no-store`) `{ success: true, seller: { id, email, name, phone_number, country, shopName, onboardingStatus, avatarUrl } }`. |
| `POST /api/seller/complete-onboarding` | `isSellerAuthenticated` | Validates `{ name?, phone_number, country, shopName }` via Zod/validator; updates `sellers` and transitions `onboardingStatus` to `'ACTIVE'`. Returns `200 { success: true, message, seller }`. |
| `POST /api/logout` | Public | Clears `access_token` and `refresh_token` cookies using matching cookie attributes. Returns `200 { success: true }`. |
| `POST /api/seller/logout` | Public | Clears `seller_access_token` and `seller_refresh_token` cookies using matching cookie attributes. Returns `200 { success: true }`. |

### 2.4 Existing Client Endpoint Enhancement

- **`GET /api/logged-in-user`**: Keep existing contract (`{ success: true, user: { id, email, name } }`) and optionally expose `avatarUrl: string | null` (nullable so existing `currentUserSchema` remains backward-compatible).
- **`POST /api/refresh-token`**: Add explicit guard `if (decoded.role !== 'user') throw new AuthError(...)` so a seller refresh token can never mint a client access token even if manually replayed.

---

## 3. JWT Claims & Shared Middleware Contract (`packages/middleware`)

### JWT Payloads

```ts
// Client JWT payload (signed into access_token / refresh_token)
type UserJwtPayload = {
  id: string;
  role: 'user';
};

// Seller JWT payload (signed into seller_access_token / seller_refresh_token)
type SellerJwtPayload = {
  id: string;
  role: 'seller';
};
```

### Middleware Specifications

1. **`isAuthenticated`** (`packages/middleware/isAuthenticated.ts` — updated):
   - Reads `req.cookies?.access_token || bearerToken`.
   - Verifies signature & expiry with `JWT_ACCESS_TOKEN_SECRET`.
   - **New check:** Enforces `decoded.role === 'user'` (returns `403` / `401` on wrong role).
   - Loads `prisma.users.findUnique({ where: { id: decoded.id } })` and assigns `req.user`.
2. **`isSellerAuthenticated`** (`packages/middleware/isSellerAuthenticated.ts` — new, exported from `packages/middleware/index.ts`):
   - Reads `req.cookies?.seller_access_token || bearerToken`.
   - Verifies signature & expiry with `JWT_ACCESS_TOKEN_SECRET`.
   - Enforces `decoded.role === 'seller'`.
   - Loads `prisma.sellers.findUnique({ where: { id: decoded.id } })` and assigns `req.seller`.
3. **`requireActiveSeller`** (optional route guard for future catalog/order/payout APIs):
   - Runs after `isSellerAuthenticated`; rejects `req.seller.onboardingStatus !== 'ACTIVE'` with `403 { status: 'error', message: 'Complete seller onboarding before accessing this resource.' }`.

---

## 4. Standardized OAuth Error Codes (`?auth_error=...`)

Both Client (`/login`, `/sign-up`) and Vendor (`/login`) map fixed query error codes to user-friendly, actionable copy (following [eshop-monochrome.md](../../design/eshop-monochrome.md) sentence case & next-step guidance):

| `auth_error` Query Value | User-Facing Alert Message (`role="alert"`) |
| --- | --- |
| `oauth_cancelled` | `"Google sign-in was cancelled. Try again or sign in with your email and password."` |
| `oauth_state_invalid` | `"Your Google sign-in session expired. Please try continuing with Google again."` |
| `email_unverified` | `"Your Google account email must be verified before signing in. Verify it in Google and try again."` |
| `oauth_unavailable` | `"Google sign-in is temporarily unavailable. Please try again shortly or use email and password."` |
| `oauth_failed` | `"We could not complete Google sign-in. Please try again."` |
| *(unknown value)* | Ignore or fall back to `"We could not complete Google sign-in. Please try again."` (never render raw query text to avoid XSS/content spoofing). |

After reading `auth_error` into local React state on mount, clean the URL query parameter via `router.replace('/login')` (or `window.history.replaceState`) so refreshing the page does not replay a stale error banner.

---

## 5. Client App (`apps/client`) UI & State Integration

### 5.1 Components to Update

- **`apps/client/src/components/common/GoogleButton/GoogleButton.tsx`**:
  - Ensure `type="button"` default so placing it near/inside forms never triggers form submit.
  - Keep `loading` prop support from `@packages/ui` `Button` so clicking shows progress and prevents double-clicks before full-page redirect completes.
- **`apps/client/src/components/common/AuthCard/AuthCard.tsx`**:
  - Remove hardcoded `disabled`, muted-surface override, and `"Google sign-in is coming soon."` copy.
  - Accept optional props:
    - `onGoogleSignIn?: () => void`
    - `googleLoading?: boolean`
    - `googleError?: string | null`
  - Or wire a shared helper `startGoogleAuth('client', returnTo)` directly inside a client wrapper so both `/login` and `/sign-up` share identical behavior without duplicating URL logic.
- **URL Builder (`apps/client/src/api/auth.ts`)**:
  ```ts
  export function getGoogleAuthUrl(returnTo = '/'): string {
    const baseUrl = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:8080';
    const url = new URL('/api/auth/google', baseUrl);
    url.searchParams.set('portal', 'client');
    if (returnTo.startsWith('/') && !returnTo.startsWith('//')) {
      url.searchParams.set('returnTo', returnTo);
    }
    return url.toString();
  }
  ```
- **Pages (`/login` and `/sign-up`)**:
  - Clicking **Continue with Google** sets `googleLoading = true` and runs `window.location.assign(getGoogleAuthUrl())`.
  - Read `useSearchParams().get('auth_error')` (wrapped in `<Suspense>` per Next.js App Router rules) and render an accessible error alert using Eshop monochrome error tokens (`role="alert"`).
- **Post-Redirect Hydration (`/`)**:
  - Because Google OAuth performs a full browser redirect to `/`, TanStack Query mounts fresh and `useUser()` executes `GET /api/logged-in-user` with the newly set `access_token` cookie, automatically updating `HeaderActions`, `HeaderBottom`, and `/profile`.

---

## 6. Vendor App (`apps/vendor`) UI, Session & Onboarding Integration

### 6.1 Switching Vendor to Dedicated Seller Endpoints

Update [`apps/vendor/src/api/auth.ts`](../../../apps/vendor/src/api/auth.ts) and [`apps/vendor/src/utils/axiosInstance.ts`](../../../apps/vendor/src/utils/axiosInstance.ts):

- `currentSellerQuery` (`queryKey: ['seller']`) -> `GET /api/logged-in-seller`
- `loginMutation` -> `POST /api/seller/login`
- `completeOnboardingMutation` -> `POST /api/seller/complete-onboarding`
- `axiosInstance` 401 refresh interceptor -> `POST /api/seller/refresh-token` (bypassing `/api/seller/login` and `/api/seller/refresh-token`; skipping forced redirect on `/api/logged-in-seller`)
- `getGoogleAuthUrl('vendor', returnTo)` -> `GET <NEXT_PUBLIC_API_URL>/api/auth/google?portal=vendor`

### 6.2 Enabling `GoogleButton` in Seller Center `AuthCard`

- Update [`apps/vendor/src/components/common/AuthCard/AuthCard.tsx`](../../../apps/vendor/src/components/common/AuthCard/AuthCard.tsx) to remove `disabled` and `"Google sign-in for merchant accounts is coming soon."` and wire live `onGoogleSignIn` + loading state.
- Update [`apps/vendor/src/app/(routes)/login/page.tsx`](../../../apps/vendor/src/app/%28routes%29/login/page.tsx) to handle `?auth_error=...` alerts and clean the query string.

### 6.3 New Route: Vendor Onboarding (`apps/vendor/src/app/(routes)/onboarding/page.tsx`)

When a merchant signs in with Google for the first time, `auth-service` redirects to `http://localhost:3001/onboarding`:

- **Access Guard**:
  - Fetches `currentSellerQuery` (`GET /api/logged-in-seller`).
  - If unauthenticated (`null`) -> redirects to `/login`.
  - If already `onboardingStatus === 'ACTIVE'` -> redirects to `/`.
- **Form Fields (using `@packages/ui` `Field`, `Label`, `Input`, `FieldError`, `Button`, RHF + Zod)**:
  1. **Store / Shop Name** (`shopName`, required, 2–80 chars)
  2. **Contact Phone Number** (`phone_number`, required, 6–32 chars — aligns with `auth.helper.ts` seller rules)
  3. **Business Country** (`country`, required, 2–100 chars — aligns with `auth.helper.ts` seller rules)
  4. **Account Owner Name** (`name`, pre-filled from Google display name, editable, 1–100 chars)
- **Submission**:
  - Posts to `POST /api/seller/complete-onboarding`.
  - On `200 OK`: invalidates `['seller']` query cache and navigates to `/` (Seller Center dashboard).
- **Dashboard Enforcement (`apps/vendor/src/app/page.tsx`)**:
  - If signed-in seller has `onboardingStatus === 'PENDING_PROFILE'`, automatically redirect to `/onboarding` (or show a blocking onboarding prompt) so incomplete merchants cannot bypass profile collection.

### 6.4 Accessibility & Monochrome Design Compliance

- Preserve `@packages/ui` monochrome tokens (`packages/ui/theme.css`) and `DM Sans` typography.
- Keep **Continue with Google** label visible while `loading={true}` (per [eshop-monochrome.md](../../design/eshop-monochrome.md#accessibility--content-contract)).
- Render OAuth error messages inside a live `role="alert"` region with both error color token and clear recovery copy.
- Ensure keyboard navigation (`Tab`, `Enter`, `Space`) reaches `GoogleButton` cleanly with the standard 2px focus ring (`focus-visible:ring-2 focus-visible:ring-focus`).
