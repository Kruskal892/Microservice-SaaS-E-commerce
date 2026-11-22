# Request and authentication flows

[Documentation hub](../README.md) · [API reference](../reference/api.md)

**Status:** Current source execution paths. **Reviewed:** 2026-11-06.
These diagrams explain code behavior, not a successful end-to-end run.

These are backend execution paths. The Next.js client renders a responsive
header, persisted theme switching, a placeholder home page, and `/login` and
`/sign-up` forms with [Tailwind tokens](../reference/design-tokens.md).
Both forms validate locally. Signup initiates the registration OTP request through
`/api/user-registration` and verifies the four-digit code through
`/api/verify-registration` (normalizing email to lowercase and redirecting to
`/login` on success). Failed registration requests offer **I received a code**
using the submitted details. Login posts credentials with cookies enabled and
redirects to `/` on success. OTP resend uses the registration endpoint with the
submitted snapshot and a server-synchronized countdown.
Its local `/api/hello` text route is independent of the gateway and is described
in the [API reference](../reference/api.md).

## Gateway request lifecycle

Source: [gateway main.ts](../../apps/api-gateway/src/main.ts).

![Gateway Request Lifecycle](../diagrams/architecture/04-gateway-request-lifecycle.svg)

CORS permits the configured browser origin; it does not establish identity.
The limiter is per process and proxy trust is disabled. Gateway error handling
does not implement a dedicated 502/504 policy. Direct auth requests bypass the
gateway quota. See [configuration](../reference/configuration.md).

## Auth request routing

Source: [auth main.ts](../../apps/auth-service/src/main.ts) and
[router](../../apps/auth-service/src/routes/auth.router.ts).

![Auth Request Routing](../diagrams/architecture/05-auth-request-routing.svg)

Auth mounts seven POST routes: registration, registration verification, login,
refresh, and three recovery routes. Recovery uses expiring single-use reset
authorization; browser/live integrations and JWT revocation remain unverified or
absent. Logout, current-user, protected, and commerce routes are not implemented.
The public registration/login/recovery/refresh routes do not require access-token
middleware. The separate current-user GET route does.

## Registration and OTP delivery

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts),
[helpers](../../apps/auth-service/src/utils/auth.helper.ts), and
[mail client](../../apps/auth-service/src/mail/mail.client.ts).

![Registration and OTP Delivery](../diagrams/architecture/06-registration-otp-delivery.svg)

Invalid input stops before the database lookup. Exceptions from Prisma, Redis,
rendering, or SMTP go through the controller's catch to shared error middleware.
SMTP rejection prevents OTP writes, but the request count has already increased.
SMTP can accept the email before a later Redis write fails; SMTP acceptance also
does not guarantee inbox delivery. Cooldown uses atomic `SET NX` and counting uses
`INCR`; the overall sequence is not one transaction. Sending must finish within
the 60-second cooldown. Initial delivery and resend
share this endpoint and the existing two-admission quota.

This endpoint does not create a user, store a password, verify a code, or issue a
session. See [authentication development](../development/authentication.md) for
key names, TTLs, and implementation gaps.

## Registration verification and account creation

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts),
[helpers](../../apps/auth-service/src/utils/auth.helper.ts), and
[prisma client](../../packages/libs/prisma/index.ts).

![Registration Verification and Account Creation](../diagrams/architecture/07-registration-verification.svg)

Registration validation is reused before account lookup; OTP format is checked
before Redis access. The helper throws validation errors and the controller forwards
them once. Matching OTPs are consumed after persistence, so hashing/database failures
preserve the code until expiry. The unique email index prevents duplicate accounts.
OTP cleanup failure after persistence is logged while the response remains successful.

## Login and JWT issuance

Sources: [controller](../../apps/auth-service/src/controller/auth.controller.ts)
and [cookie helper](../../apps/auth-service/src/utils/cookies/setCookies.ts).

![Login and JWT Issuance](../diagrams/architecture/08-login-jwt-issuance.svg)

Both JWTs contain user ID and fixed `role: 'user'`; each uses its own environment
signing secret. Both cookies use HttpOnly, Secure, SameSite=None, and a 7-day
cookie lifetime. A retained access cookie does not extend the JWT's 15-minute
expiry. Refresh consumes the refresh cookie as described below. Shared access-token
middleware protects `GET /api/logged-in-user`. Logout and persistent
session/revocation state are absent. Unexpected errors, including absent-body destructuring or
missing signing secrets, are forwarded to shared error handling. See the
[API contract](../reference/api.md#login-and-jwt-cookies) for exact responses.

## Access-token refresh

Source: [refreshToken](../../apps/auth-service/src/controller/auth.controller.ts).

![Access-Token Refresh](../diagrams/architecture/09-access-token-refresh.svg)

Database/configuration/signing errors use shared 500 handling. The access cookie
retains seven days even though the JWT lasts 15 minutes. Axios shares one refresh
Promise across concurrent 401s and retries each request once. A final current-user
401 becomes signed out without redirecting public pages. Rotation and revocation
remain absent. See the [end-to-end session walkthrough](../development/session-flow.md).

## Shared middleware invocation

[`isAuthenticated`](../../packages/middleware/isAuthenticated.ts) protects
`GET /api/logged-in-user` and remains reusable for future protected routes.
The current-user controller returns only public fields with HTTP 200/no-store;
the header and `/profile` share that result through `currentUserQuery`.

![Shared Middleware Invocation](../diagrams/architecture/10-shared-middleware-invocation.svg)

This middleware authenticates a user; it does not enforce role-based access. Its
direct 401 JSON contains only `message`; refresh uses the shared `status`/`message`
envelope.

## Password recovery execution paths

Sources: [router](../../apps/auth-service/src/routes/auth.router.ts),
[controller](../../apps/auth-service/src/controller/auth.controller.ts),
[OTP helper](../../apps/auth-service/src/utils/auth.helper.ts), and
[reset authorization](../../apps/auth-service/src/utils/password-reset.ts).

These public endpoints enforce recovery authorization through a purpose-specific
OTP and a five-minute single-use reset grant. The frontend connects all three
steps on `/forgot-password` and presents a success message with a sign-in link.

![Password Recovery Execution Paths](../diagrams/architecture/11-password-recovery-paths.svg)

Recovery and registration codes/attempts have separate keys; request quota,
cooldown, and lock keys remain shared. A later verified code supersedes the
previous reset grant. Redis stores one digest bound to the token, account ID,
and current password hash; the helper no longer serializes a grant object.
Concurrent consumption, expired grants, and earlier-password grants cannot update
an account. Hashing failure preserves the grant; database failure after consumption
requires a new code. Existing JWTs are not revoked. See the
[API reference](../reference/api.md#password-recovery) for exact responses and
[recovery limitations](../development/authentication.md#password-recovery).

## Shared error path

Source: [error-middleware.ts](../../packages/error-handler/error-middleware.ts).

![Shared Error Path](../diagrams/architecture/12-shared-error-path.svg)

The parser-status check precedes `AppError` handling. Unmatched routes use
Express's default 404, and gateway quota rejection has its own envelope.
The [API reference](../reference/api.md#shared-error-handler-auth-service)
owns exact response formats.
