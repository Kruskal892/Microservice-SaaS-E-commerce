# Google Cloud Console & Local Environment Setup Guide

[Google OAuth hub](README.md) · [Architecture & Security](architecture-and-security.md) · [Configuration reference](../../reference/configuration.md)

**Status:** Operator setup guide for upcoming Google OAuth implementation. **Created:** 2026-11-30.

---

## 1. Google Cloud Console Setup (Step-by-Step)

Because both Client (`apps/client`) and Vendor (`apps/vendor`) authenticate through the single centralized callback on `apps/api-gateway` -> `apps/auth-service`, you only need **one OAuth 2.0 Web Application Client per environment** (Local Dev, Staging, Production).

### Step 1: Create or Select a Google Cloud Project

1. Open [Google Cloud Console](https://console.cloud.google.com/).
2. Create a project (for example, `eshop-auth-dev` for local development; use a separate project for production).

### Step 2: Configure the OAuth Consent Screen (Google Auth Platform)

1. Navigate to **APIs & Services -> OAuth consent screen** (or **Google Auth Platform -> Branding / Audience**).
2. Choose **User Type: External** (required so arbitrary customers and external vendors with personal Gmail or Google Workspace accounts can sign in).
3. Fill in app information:
   - **App name:** `Eshop` (or `Eshop (Local Dev)`)
   - **User support email:** Your developer/support email
   - **Developer contact email:** Your team email
4. **Data Access / Scopes:** Add only the minimal OpenID Connect scopes:
   - `openid`
   - `.../auth/userinfo.email`
   - `.../auth/userinfo.profile`
   - *(Do **not** request sensitive or restricted scopes — this avoids unnecessary Google app verification delays.)*
5. **Test Users (while Publishing Status = Testing):**
   - Add the Gmail/Workspace emails you will use to test both Client and Vendor sign-in locally.
   - Before public launch, switch Publishing Status to **In production**.

### Step 3: Create OAuth 2.0 Client Credentials

1. Navigate to **APIs & Services -> Credentials -> Create Credentials -> OAuth client ID**.
2. Select **Application type: Web application**.
3. Name it `Eshop Auth Gateway (Local)`.
4. **Authorized JavaScript origins** (optional for server-side redirect flow, recommended to leave minimal):
   - `http://localhost:8080`
5. **Authorized redirect URIs** (exact match required — protocol, host, port, and path):
   - Local development:
     ```text
     http://localhost:8080/api/auth/google/callback
     ```
   - Staging example:
     ```text
     https://api.staging.eshop.example/api/auth/google/callback
     ```
   - Production example:
     ```text
     https://api.eshop.example/api/auth/google/callback
     ```
6. Click **Create** and copy the **Client ID** (`*.apps.googleusercontent.com`) and **Client Secret**.

> [!CAUTION]
> Never commit `GOOGLE_CLIENT_SECRET` to Git, never prefix it with `NEXT_PUBLIC_`, and never log it in application output or CI logs.

---

## 2. Environment Variables Configuration

### 2.1 Root `.env` (consumed by `apps/api-gateway` and `apps/auth-service`)

Add the following variables to the root `.env` (and placeholders to `.env.example`):

```dotenv
# Existing infrastructure
DATABASE_URL=mongodb://127.0.0.1:27017/eshop
REDIS_DATABASE_URL=redis://127.0.0.1:6379
JWT_ACCESS_TOKEN_SECRET=replace-with-a-unique-access-token-secret
JWT_REFRESH_TOKEN_SECRET=replace-with-a-different-refresh-token-secret
AUTH_SERVICE_URL=http://localhost:6001

# Multi-portal origins & CORS allowlist (comma-separated, no trailing slashes)
CLIENT_APP_URL=http://localhost:3000
VENDOR_APP_URL=http://localhost:3001
CORS_ALLOWED_ORIGINS=http://localhost:3000,http://localhost:3001

# Cookie policy (Local HTTP: false + lax | Production HTTPS: true + lax or none)
COOKIE_SECURE=false
COOKIE_SAME_SITE=lax

# Google OAuth 2.0 (Server-side only)
GOOGLE_CLIENT_ID=replace-with-google-client-id.apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=replace-with-google-client-secret
GOOGLE_CALLBACK_URL=http://localhost:8080/api/auth/google/callback
```

### 2.2 Frontend App `.env` Files

- **`apps/client/.env`**:
  ```dotenv
  NEXT_PUBLIC_API_URL=http://localhost:8080
  ```
- **`apps/vendor/.env`**:
  ```dotenv
  NEXT_PUBLIC_API_URL=http://localhost:8080
  ```

> [!NOTE]
> Notice `apps/client/src/utils/axiosInstance.ts` currently falls back to `http://localhost:3000` if `NEXT_PUBLIC_API_URL` is unset, whereas `apps/vendor` falls back to `http://localhost:8080`. Always set `NEXT_PUBLIC_API_URL=http://localhost:8080` in `apps/client/.env` during local development so both Axios requests and Google OAuth initiation hit the API Gateway.

---

## 3. Running All Four Apps Locally

Ensure MongoDB (`:27017`) and Redis (`:6379`) are running, then start services in separate terminals (with `PORT` unset in `.env`):

1. **Backend (Gateway `:8080` + Auth Service `:6001`)**:
   ```sh
   npm run dev
   ```
2. **Client Storefront (`:3000`)**:
   ```sh
   npm run client
   ```
3. **Vendor Seller Center (`:3001`)**:
   ```sh
   npx nx dev @microservice-eshop/vendor --port=3001
   ```
4. **Apply Prisma Schema & Indexes (after Phase 1 implementation)**:
   ```sh
   npx prisma generate
   npx prisma db push
   ```

---

## 4. Production Deployment Topology Checklist

When deploying to production domains, align these four settings together:

| Setting | Recommended Same-Site Subdomain Setup |
| --- | --- |
| Client URL | `https://eshop.example.com` |
| Vendor URL | `https://seller.eshop.example.com` |
| API Gateway URL | `https://api.eshop.example.com` |
| `GOOGLE_CALLBACK_URL` | `https://api.eshop.example.com/api/auth/google/callback` |
| `CORS_ALLOWED_ORIGINS` | `https://eshop.example.com,https://seller.eshop.example.com` |
| `COOKIE_SECURE` | `true` |
| `COOKIE_SAME_SITE` | `lax` (works across sibling subdomains of `eshop.example.com` without third-party cookie blocking! Use `none` only if API and frontends are on completely different registrable domains.) |

---

## 5. Local Troubleshooting Playbook

| Symptom | Root Cause | Fix |
| --- | --- | --- |
| Google shows **`Error 400: redirect_uri_mismatch`** | `GOOGLE_CALLBACK_URL` does not match Google Console byte-for-byte (e.g., `6001` vs `8080`, `127.0.0.1` vs `localhost`, or trailing `/`). | Set both to exact `http://localhost:8080/api/auth/google/callback`. |
| Redirected to `/login?auth_error=oauth_state_invalid` every time | Mixed `localhost` and `127.0.0.1` hostnames caused `oauth_state_bind` cookie not to be sent back on callback, or `COOKIE_SECURE=true` on plain HTTP. | Use `localhost` consistently across `CLIENT_APP_URL`, `VENDOR_APP_URL`, `NEXT_PUBLIC_API_URL`, and `GOOGLE_CALLBACK_URL`; set `COOKIE_SECURE=false` and `COOKIE_SAME_SITE=lax` locally. |
| Vendor (`:3001`) fails `GET /api/logged-in-seller` with CORS error | `http://localhost:3001` missing from `CORS_ALLOWED_ORIGINS` in Gateway or Auth Service. | Add `http://localhost:3001` to `CORS_ALLOWED_ORIGINS` and restart both backend services. |
| Google shows **`Error 403: access_denied` (App has not completed verification)** | Consent screen is in **Testing** mode and your Google account is not listed under Test Users. | Add your email under Google Cloud Console -> OAuth consent screen -> Test users. |
| Prisma throws **`E11000 duplicate key error`** on `oauth_accounts` or `images` | Explicit `null` stored on a unique nullable field or missing compound index push. | Ensure `oauth_accounts` has no `@unique` on `userId`/`sellerId`, omit unused optional fields (`undefined`, not `null`), and run `npx prisma db push`. |
| Signed in via Google, redirected to `/`, but header still shows signed out | Cookies were set on `:6001` instead of `:8080`, or `NEXT_PUBLIC_API_URL` pointed to `:3000` instead of `:8080`. | Ensure browser initiates OAuth and Axios calls against the same API Gateway origin (`http://localhost:8080`). |
